# Copyright (c) 2026 dev4fun. All rights reserved.
#
# This program is free software; you can redistribute it and/or modify
# it under the terms of the GNU General Public License, version 2.0,
# as published by the Free Software Foundation.
#
# This program is designed to work with certain software (including
# but not limited to OpenSSL) that is licensed under separate terms, as
# designated in a particular file or component or in included license
# documentation.  The authors of MySQL hereby grant you an additional
# permission to link the program and your derivative works with the
# separately licensed software that they have either included with
# the program or referenced in the documentation.
# This program is distributed in the hope that it will be useful,  but
# WITHOUT ANY WARRANTY; without even the implied warranty of
# MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See
# the GNU General Public License, version 2.0, for more details.
#
# You should have received a copy of the GNU General Public License
# along with this program; if not, write to the Free Software Foundation, Inc.,

"""Request guard for the loopback API: Host and Origin validation and request body limits.

The guard checks browser origins and protects against DNS rebinding before CORS and routing.
CORS answers allowed preflights before the launch credential is checked.
"""

import ipaddress
import os
import re
from collections.abc import Awaitable, Callable, Iterable, MutableMapping
from io import BytesIO
from typing import Any

from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware

from app.desktop_credential import HEADER as CREDENTIAL_HEADER
from app.services.mysql_restore import MAX_UPLOAD

Scope = MutableMapping[str, Any]
Message = MutableMapping[str, Any]
Receive = Callable[[], Awaitable[Message]]
Send = Callable[[Message], Awaitable[None]]
ASGIApp = Callable[[Scope, Receive, Send], Awaitable[None]]

LOOPBACK_HOSTS = frozenset({"127.0.0.1", "localhost", "[::1]"})

#: Vite, the Windows virtual host and the macOS and Linux app scheme.
ALLOWED_ORIGINS = ("http://localhost:5173", "http://127.0.0.1:5173", "http://localhost:5174", "http://127.0.0.1:5174",
                   "https://appassets.example", "sqlstudio://app")

ALLOWED_HOSTS_ENVIRONMENT = "SQL_API_ALLOWED_HOSTS"
MAX_BODY_MB_ENVIRONMENT = "SQL_API_MAX_BODY_MB"

MIB = 1024 * 1024
#: Allow generous room for ordinary requests while bounding memory use per request.
DEFAULT_BODY_LIMIT = 16 * MIB

#: Streaming endpoints and their minimum guard limits in bytes.
BODY_LIMITS = (
    (r"/api/sessions/[^/]+/administration/restore", MAX_UPLOAD),  # a dump upload, limited again by the endpoint
    (r"/api/connections/import", 24 * MIB),  # XML of up to 5,000,000 characters, up to 4 bytes each in UTF-8
    (r"/api/models(/.*)?", 64 * MIB),  # model files are up to 50 MiB
    # Snapshots carry up to 4,000,000 characters per view or routine definition and up to 20,000 tables and views per
    # schema, so no fixed size covers them all; the limit equals the restore upload, the largest body the API takes.
    (r"/api/migrations(/.*)?", 256 * MIB),
)

_DEFAULT_PORTS = {"http": 80, "https": 443, "ws": 80, "wss": 443}
_HOST_LABEL = re.compile(r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?")


def _valid_host_name(name: str) -> bool:
    """Validate a lower-case name without a port, using the same syntax for settings and requests."""
    if re.fullmatch(r"\[[0-9a-f:]+\]", name):
        try:
            ipaddress.IPv6Address(name[1:-1])
        except ValueError:
            return False
        return True
    return len(name) <= 253 and all(_HOST_LABEL.fullmatch(label) for label in name.split("."))


def hosts_from_environment() -> frozenset[str]:
    """Extra host names from SQL_API_ALLOWED_HOSTS (comma separated, no ports); empty by default."""
    hosts = frozenset(item.strip().lower() for item in os.getenv(ALLOWED_HOSTS_ENVIRONMENT, "").split(",") if item.strip())
    for host in hosts:
        if not _valid_host_name(host):
            raise ValueError(f"{ALLOWED_HOSTS_ENVIRONMENT} requires host names without ports and IPv6 in brackets.")
    return hosts


def body_limit_from_environment() -> int:
    """Return the default request body limit in bytes, validating the setting at startup."""
    value = os.getenv(MAX_BODY_MB_ENVIRONMENT, "").strip()
    if not value:
        return DEFAULT_BODY_LIMIT
    match = re.fullmatch(r"0*([0-9]{1,4})", value)
    if match and 1 <= (mib := int(match[1])) <= 1024:
        return mib * MIB
    raise ValueError(f"{MAX_BODY_MB_ENVIRONMENT} must be a whole number from 1 to 1024 MiB.")


def _parse_host(value: str, default_port: int) -> tuple[str, int] | None:
    """Split a Host header into a lower-case host name (IPv6 in brackets) and port; None when malformed."""
    value = value.strip().lower()
    if value.startswith("["):
        end = value.find("]")
        if end < 0:
            return None
        name, rest = value[:end + 1], value[end + 1:]
    else:
        name, separator, rest = value.partition(":")
        rest = separator + rest if separator else ""
    if not _valid_host_name(name):
        return None
    if not rest:
        return name, default_port
    if not re.fullmatch(r":[0-9]{1,5}", rest):
        return None
    port = int(rest[1:])
    return (name, port) if 0 < port < 65536 else None


class RequestGuard:
    """Rejects foreign Host and Origin headers, cross-site fetches without Origin and oversized request bodies.

    ``body_limits`` maps path patterns (matched with ``re.fullmatch``) to larger limits for endpoints that legitimately
    receive more than ``default_body_limit`` bytes. Rejections are JSON ``{"detail": ...}`` with fixed messages
    that never repeat what the client sent.
    """

    def __init__(self, app: ASGIApp, *, allowed_hosts: Iterable[str] = (), allowed_origins: Iterable[str] = ALLOWED_ORIGINS,
                 default_body_limit: int = DEFAULT_BODY_LIMIT,
                 body_limits: Iterable[tuple[str, int]] = ()) -> None:
        self.app = app
        self.allowed_hosts = LOOPBACK_HOSTS | {host.lower() for host in allowed_hosts}
        self.allowed_origins = tuple(allowed_origins)
        self.default_body_limit = default_body_limit
        self.body_limits = tuple((re.compile(pattern), limit) for pattern, limit in body_limits)

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            # WebSockets and lifespan: the API has none, but never let them bypass the checks.
            if scope["type"] == "websocket":
                await send({"type": "websocket.close", "code": 1008})
                return
            await self.app(scope, receive, send)
            return
        headers = self._headers(scope)
        path_limit = self._path_body_limit(scope["path"])
        limit = self.default_body_limit if path_limit is None else max(path_limit, self.default_body_limit)
        rejection = self._check_host_and_origin(scope, headers) or self._check_content_length(headers, limit)
        if rejection is not None:
            await self._respond(send, *rejection, origin=headers.get("origin"))
            return
        # A handler that ignores its body never calls receive(). Check unknown lengths before it can act.
        unknown_length = "content-length" not in headers or "transfer-encoding" in headers
        if unknown_length and path_limit is None:
            await self._dispatch_buffered(scope, receive, send, limit, headers.get("origin"))
            return
        await self._guard_body(scope, receive, send, limit, headers.get("origin"))

    @staticmethod
    def _headers(scope: Scope) -> dict[str, str]:
        """Header values by lower-case name; a repeated header becomes an empty (invalid) value."""
        result: dict[str, str] = {}
        for raw_name, raw_value in scope["headers"]:
            name = raw_name.decode("latin-1").lower()
            result[name] = "" if name in result else raw_value.decode("latin-1")
        return result

    def _check_host_and_origin(self, scope: Scope, headers: dict[str, str]) -> tuple[int, str] | None:
        server = scope.get("server")
        # The port the server listens on, taken from the connection and not from the request.
        listening_port = server[1] if server else None
        scheme = scope.get("scheme", "http")
        default_port = _DEFAULT_PORTS.get(scheme, 80)
        parsed = _parse_host(headers.get("host", ""), default_port)
        if parsed is None:
            return 400, "Invalid Host header."
        name, port = parsed
        if name not in self.allowed_hosts or port != listening_port:
            return 400, "Host not allowed."

        origin = headers.get("origin")
        if origin is None:
            # Browsers always send Origin on cross-origin POSTs; a cross-site GET may carry only fetch metadata.
            if headers.get("sec-fetch-site", "").strip().lower() == "cross-site":
                return 403, "Cross-site requests are not allowed."
            return None
        if origin in self.allowed_origins:
            return None
        # The API's /docs page shares only this loopback origin, even when other names resolve locally.
        suffix = "" if listening_port == default_port else f":{listening_port}"
        if name in LOOPBACK_HOSTS and origin == f"{scheme}://{name}{suffix}":
            return None
        return 403, "Origin not allowed."

    def _path_body_limit(self, path: str) -> int | None:
        for pattern, limit in self.body_limits:
            if pattern.fullmatch(path):
                return limit
        return None

    @staticmethod
    def _check_content_length(headers: dict[str, str], limit: int) -> tuple[int, str] | None:
        value = headers.get("content-length")
        if value is None:
            return None
        if not value.isascii() or not value.isdigit():
            return 400, "Invalid Content-Length header."
        try:
            length = int(value)
        except ValueError:  # Python limits the number of digits in an integer conversion.
            return 400, "Invalid Content-Length header."
        if length > limit:
            return 413, "Request body is too large."
        return None

    async def _dispatch_buffered(self, scope: Scope, receive: Receive, send: Send, limit: int, origin: str | None) -> None:
        """Validate a small body before dispatch and replay it once, forwarding subsequent disconnects."""
        with BytesIO() as buffer:
            while True:
                message = await receive()
                if message["type"] == "http.disconnect":
                    return
                chunk = message.get("body", b"")
                if buffer.tell() + len(chunk) > limit:
                    await self._respond(send, 413, "Request body is too large.", origin=origin)
                    return
                buffer.write(chunk)
                if not message.get("more_body", False):
                    break
            body: bytes | None = buffer.getvalue()

        async def replay() -> Message:
            nonlocal body
            if body is None:
                return await receive()
            data, body = body, None
            return {"type": "http.request", "body": data, "more_body": False}

        await self.app(scope, replay, send)

    async def _guard_body(self, scope: Scope, receive: Receive, send: Send, limit: int, origin: str | None) -> None:
        """Run the app and stop the request with 413 once the body read from the stream passes the limit."""
        received = 0
        exceeded = False
        started = False

        async def counting_receive() -> Message:
            nonlocal received, exceeded
            message = await receive()
            if message["type"] == "http.request":
                received += len(message.get("body", b""))
                if received > limit:
                    exceeded = True
                    raise _BodyTooLarge
            return message

        async def guarded_send(message: Message) -> None:
            nonlocal started
            if exceeded and not started:
                return  # The app's own reply to the broken body is replaced by the 413 below.
            started = started or message["type"] == "http.response.start"
            await send(message)

        try:
            await self.app(scope, counting_receive, guarded_send)
        except Exception:
            # The app may translate or wrap the read failure; the 413 below is the answer either way.
            if not exceeded:
                raise
        if exceeded and not started:
            await self._respond(send, 413, "Request body is too large.", origin=origin)

    async def _respond(self, send: Send, status: int, detail: str, *, origin: str | None) -> None:
        body = b'{"detail":"' + detail.encode("ascii") + b'"}'
        headers = [(b"content-type", b"application/json"), (b"content-length", str(len(body)).encode("ascii")),
                   (b"connection", b"close")]
        if origin in self.allowed_origins:
            # An allowed page can read the reason; the value comes from the allowlist, not from the request.
            allowed = self.allowed_origins[self.allowed_origins.index(origin)]
            headers += [(b"access-control-allow-origin", allowed.encode("ascii")), (b"vary", b"Origin")]
        await send({"type": "http.response.start", "status": status, "headers": headers})
        await send({"type": "http.response.body", "body": body})


class _BodyTooLarge(Exception):
    """Raised inside the app's receive call when the streamed body passes its limit."""


def install_request_guard(app: FastAPI) -> None:
    """Add CORS and the guard with the project's allowlists; the guard is added last, so it runs first."""
    app.add_middleware(CORSMiddleware, allow_origins=list(ALLOWED_ORIGINS),
                       allow_methods=["GET", "POST", "PUT", "DELETE", "OPTIONS"], allow_headers=["Content-Type", CREDENTIAL_HEADER])
    app.add_middleware(RequestGuard, allowed_hosts=hosts_from_environment(),
                       default_body_limit=body_limit_from_environment(), body_limits=BODY_LIMITS)
