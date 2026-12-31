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
pipe and to its own page, injected before the page's scripts run. Every API request must carry it in
``X-Endless-Credential``. Other web content cannot read the credential, so any request it makes to the loopback port
is refused before it reaches the API, simple "no-preflight" requests included. The credential is never written to a
URL, a log or ``config.json``.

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

    def __init__(self, app: Any, credential: str) -> None:
        self.app = app
        self._credential = _validated(credential)

    def _allowed(self, scope: dict[str, Any]) -> bool:
        supplied = b""
        for key, value in scope.get("headers") or ():
            if key == _HEADER_KEY:
                supplied = value
        return hmac.compare_digest(supplied, self._credential)

    async def __call__(self, scope: dict[str, Any], receive: Any, send: Any) -> None:
        kind = scope["type"]
        if kind == "http" and scope.get("method") != "OPTIONS" and not self._allowed(scope):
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
