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
# 51 Franklin St, Fifth Floor, Boston, MA 02110-1301 USA

"""The per-launch credential of the local API.

A desktop host makes a fresh random credential for each launch. It hands it to its backend over the private stdin
pipe and to its own page, injected before the page's scripts run. Protected API requests must carry it in
``X-Endless-Credential``. Other web content cannot read the credential, so any request it makes to the loopback port
is refused before it reaches the API, simple "no-preflight" requests included. The credential is never written to a
URL, a log or ``config.json``. A standalone backend generates its own credential and publishes it in the
locked per-user folder for Vite and local clients.

CORS preflight requests (``OPTIONS``) carry no custom headers by design and pass through to the CORS middleware, which
runs outside this guard.
"""

from __future__ import annotations

import base64
import hmac
import ipaddress
import json
import logging
import os
import re
import secrets
import sys
import tempfile
import time
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from contextvars import ContextVar
from pathlib import Path
from typing import Any
from urllib.parse import unquote

from fastapi import FastAPI
from starlette.applications import Starlette
from starlette.datastructures import QueryParams
from starlette.middleware import Middleware
from starlette.responses import JSONResponse

log = logging.getLogger(__name__)
HEADER = "X-Endless-Credential"
#: What hosts generate: 32 or more URL-safe characters.
CREDENTIAL = re.compile(r"[A-Za-z0-9_-]{32,256}")

_HEADER_KEY = HEADER.lower().encode("ascii")
_REFUSED = json.dumps({"detail": "Missing or invalid SQLStudio2 API credential."}).encode()
_PUBLIC_PATHS = frozenset({"/docs", "/docs/oauth2-redirect", "/openapi.json"})
_IDENTITY_PATH = "/api/identity"
_NONCE = re.compile(r"[A-Za-z0-9_-]{22,128}")
_desktop_launch = ContextVar("desktop_launch", default=False)


@contextmanager
def desktop_launch() -> Iterator[None]:
    """While importing the desktop app, leave guard installation to the launcher with the host's credential."""
    token = _desktop_launch.set(True)
    try:
        yield
    finally:
        _desktop_launch.reset(token)


def standalone_credential() -> str | None:
    """Choose the standalone credential once, before the middleware stack is built."""
    if _desktop_launch.get():
        return None
    setting = os.getenv("SQL_API_NO_CREDENTIAL", "")
    if setting == "1":
        log.warning("SQL_API_NO_CREDENTIAL=1 disables API authentication. Any local process can access this backend.")
        return None
    if setting not in ("", "0"):
        raise ValueError("SQL_API_NO_CREDENTIAL must be 0 or 1.")
    return secrets.token_urlsafe(32)


def _update_file(operation: Callable[[], object]) -> None:
    # Windows readers can briefly deny sharing for replacement or deletion.
    retries = 3 if sys.platform == "win32" else 0
    for _ in range(retries):
        try:
            operation()
            return
        except PermissionError:
            time.sleep(0.05)
    operation()


@contextmanager
def credential_file(directory: Path, credential: str | None) -> Iterator[None]:
    """Publish the standalone credential for the lifetime of the server, under the data directory lock."""
    if credential is None:
        yield
        return
    path = directory / "api-credential.json"
    record = {"credential": credential, "pid": os.getpid()}
    # NamedTemporaryFile creates a private file (0600 on POSIX). On Windows the per-user AppData ACL is the boundary.
    temporary = tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=directory, delete=False)
    try:
        with temporary:
            json.dump(record, temporary)
        _update_file(lambda: Path(temporary.name).replace(path))
    finally:
        _update_file(lambda: Path(temporary.name).unlink(missing_ok=True))
    try:
        yield
    finally:
        try:
            if json.loads(path.read_text(encoding="utf-8")) == record:
                _update_file(path.unlink)
        except FileNotFoundError:
            pass
        except (OSError, ValueError):
            log.warning("Could not verify or remove the standalone API credential file.")


def declare_credential_header(app: FastAPI) -> None:
    """Advertise the middleware's header to Swagger using FastAPI's cached schema."""
    generate = app.openapi

    def openapi() -> dict[str, Any]:
        schema = generate()
        schemes = schema.setdefault("components", {}).setdefault("securitySchemes", {})
        schemes["EndlessCredential"] = {"type": "apiKey", "in": "header", "name": HEADER}
        schema["security"] = [{"EndlessCredential": []}]
        return schema

    app.openapi = openapi


def exclude_identity_query(record: logging.LogRecord) -> bool:
    """Omit GET requests with a query on the exact identity path from Uvicorn's access log."""
    request, separator, _ = record.getMessage().partition("?")
    _, _, path = request.partition('"GET ')
    return not separator or unquote(path) != _IDENTITY_PATH


def _validated(credential: str) -> bytes:
    if not CREDENTIAL.fullmatch(credential):
        raise ValueError("The desktop credential must be 32 to 256 URL-safe characters.")
    return credential.encode("ascii")


class CredentialGuard:
    """Prove the listener's identity and require its launch credential on protected requests."""

    def __init__(self, app: Any, credential: str) -> None:
        self.app = app
        self._credential = _validated(credential)

    def _allowed(self, scope: dict[str, Any]) -> bool:
        supplied = b""
        for key, value in scope.get("headers") or ():
            if key == _HEADER_KEY:
                supplied = value
        return hmac.compare_digest(supplied, self._credential)

    def _identity(self, scope: dict[str, Any]) -> JSONResponse:
        nonces = QueryParams(scope["query_string"]).getlist("nonce")
        if len(nonces) != 1 or not _NONCE.fullmatch(nonces[0]):
            return JSONResponse({"detail": "Invalid identity nonce."}, status_code=400)
        # A relay can forward the Host header. Bind the proof to the accepted socket instead.
        server = scope.get("server")
        if not server or server[1] is None:
            return JSONResponse({"detail": "Missing listening address."}, status_code=400)
        try:
            address = ipaddress.ip_address(server[0])
        except ValueError:
            return JSONResponse({"detail": "Invalid listening address."}, status_code=400)
        if isinstance(address, ipaddress.IPv6Address) and address.ipv4_mapped is not None:
            address = address.ipv4_mapped
        message = f"sqlstudio2-identity-v1\n{address}\n{server[1]}\n{nonces[0]}".encode("ascii")
        digest = hmac.digest(self._credential, message, "sha256")
        proof = base64.urlsafe_b64encode(digest).rstrip(b"=").decode("ascii")
        return JSONResponse({"proof": proof}, headers={"Cache-Control": "no-store"})

    async def __call__(self, scope: dict[str, Any], receive: Any, send: Any) -> None:
        kind = scope["type"]
        if kind == "http" and scope.get("method") == "GET" and scope.get("path") == _IDENTITY_PATH:
            await self._identity(scope)(scope, receive, send)
            return
        if (kind == "http" and scope.get("method") != "OPTIONS"
                and scope.get("path") not in _PUBLIC_PATHS and not self._allowed(scope)):
            await send({"type": "http.response.start", "status": 401,
                        "headers": [(b"content-type", b"application/json"), (b"content-length", str(len(_REFUSED)).encode())]})
            await send({"type": "http.response.body", "body": _REFUSED})
            return
        if kind == "websocket" and not self._allowed(scope):
            await send({"type": "websocket.close", "code": 1008})
            return
        await self.app(scope, receive, send)


def require_credential(application: Any, credential: str) -> Any:
    """``application`` guarded by ``credential``.

    A Starlette or FastAPI application gets the guard as its innermost middleware. CORS then still answers preflight
    requests and adds its headers to refusals, so the page sees a 401 rather than a network error. Any other ASGI
    application is wrapped.
    """
    if isinstance(application, Starlette):
        if application.middleware_stack is not None:
            raise RuntimeError("The credential must be required before the application serves requests.")
        _validated(credential)  # now, not on the first request
        application.user_middleware.append(Middleware(CredentialGuard, credential=credential))
        return application
    return CredentialGuard(application, credential)
