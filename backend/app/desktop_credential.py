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

"""The per-launch credential of a desktop backend.

A desktop host makes a fresh random credential for each launch. It hands it to its backend over the private stdin
pipe and to its own page, injected before the page's scripts run. Page requests carry it in ``X-Endless-Credential``.
Only the external MCP tools require a separate launch token in the same header. Requests from other web content
are refused before they reach the API, simple "no-preflight" requests included. Neither credential is written to
a URL, a log or ``config.json``.

CORS preflight requests (``OPTIONS``) carry no custom headers by design and pass through to the CORS middleware, which
runs outside this guard.
"""

from __future__ import annotations

import hmac
import json
import re
from typing import Any

from starlette.applications import Starlette
from starlette.middleware import Middleware
from starlette.requests import ClientDisconnect, Request
from starlette.responses import Response

from app.mcp_channel import PROOF_PATH, channel_proof

HEADER = "X-Endless-Credential"
#: What hosts generate: 32 or more URL-safe characters.
CREDENTIAL = re.compile(r"[A-Za-z0-9_-]{32,256}")

_HEADER_KEY = HEADER.lower().encode("ascii")
_REFUSED = json.dumps({"detail": "This request is not from the SQLStudio2 window that started this backend."}).encode()


def _validated(credential: str) -> bytes:
    if not CREDENTIAL.fullmatch(credential):
        raise ValueError("The desktop credential must be 32 to 256 URL-safe characters.")
    return credential.encode("ascii")


class CredentialGuard:
    """ASGI middleware: refuses HTTP and WebSocket requests without the launch's credential."""

    def __init__(self, app: Any, credential: str, mcp_token: str | None = None) -> None:
        self.app = app
        self._credential = _validated(credential)
        self._mcp_token = _validated(mcp_token) if mcp_token is not None else None
        if self._mcp_token == self._credential:
            raise ValueError("The MCP and desktop credentials must be distinct.")

    def _allowed(self, scope: dict[str, Any]) -> bool:
        supplied = [value for key, value in scope.get("headers") or () if key.lower() == _HEADER_KEY]
        external = scope.get("path", "").startswith("/api/mcp/agent/")
        expected = self._mcp_token if external else self._credential
        if expected is None or len(supplied) != 1 or not hmac.compare_digest(supplied[0], expected):
            return False
        # The standalone development API has no guard and must never serve either side of this channel.
        if self._mcp_token is not None:
            scope["sqlstudio.mcp"] = "agent" if external else "page"
        return True

    async def __call__(self, scope: dict[str, Any], receive: Any, send: Any) -> None:
        kind = scope["type"]
        if kind == "http" and scope.get("path") == PROOF_PATH and self._mcp_token is not None:
            # Answer here, never dispatch an unauthenticated request to the app.
            request = Request(scope, receive)
            response = Response(status_code=401)
            if (request.method == "POST" and scope.get("raw_path") == PROOF_PATH.encode("ascii")
                    and not scope.get("query_string") and HEADER not in request.headers
                    and request.headers.getlist("content-length") == ["64"] and "transfer-encoding" not in request.headers):
                try:
                    nonce = await request.body()
                except ClientDisconnect:
                    return
                if re.fullmatch(rb"[0-9a-f]{64}", nonce):
                    response = Response(channel_proof(self._mcp_token, nonce), media_type="application/octet-stream")
            await response(scope, receive, send)
            return
        if kind == "http" and scope.get("method") != "OPTIONS" and not self._allowed(scope):
            await send({"type": "http.response.start", "status": 401,
                        "headers": [(b"content-type", b"application/json"), (b"content-length", str(len(_REFUSED)).encode())]})
            await send({"type": "http.response.body", "body": _REFUSED})
            return
        if kind == "websocket" and not self._allowed(scope):
            await send({"type": "websocket.close", "code": 1008})
            return
        await self.app(scope, receive, send)


def require_credential(application: Any, credential: str, *, mcp_token: str | None = None) -> Any:
    """``application`` guarded by ``credential``.

    A Starlette or FastAPI application gets the guard as its innermost middleware. CORS then still answers preflight
    requests and adds its headers to refusals, so the page sees a 401 rather than a network error. Any other ASGI
    application is wrapped.
    """
    if isinstance(application, Starlette):
        if application.middleware_stack is not None:
            raise RuntimeError("The credential must be required before the application serves requests.")
        _validated(credential)  # now, not on the first request
        application.user_middleware.append(Middleware(CredentialGuard, credential=credential, mcp_token=mcp_token))
        return application
    return CredentialGuard(application, credential, mcp_token)
