"""A stand-in ASGI application for desktop_backend.py tests: it answers every request with its process id.

ENDLESS_FIXTURE_IMPORT_ERROR=1 makes the import fail; ENDLESS_FIXTURE_IMPORT_DELAY=<seconds> makes it slow.
"""

import json
import os
import time

if os.environ.get("ENDLESS_FIXTURE_IMPORT_ERROR") == "1":
    raise RuntimeError("fixture import failure")
time.sleep(float(os.environ.get("ENDLESS_FIXTURE_IMPORT_DELAY") or 0))


async def app(scope, receive, send):
    if scope["type"] == "lifespan":
        while True:
            message = await receive()
            if message["type"] == "lifespan.startup":
                await send({"type": "lifespan.startup.complete"})
            elif message["type"] == "lifespan.shutdown":
                await send({"type": "lifespan.shutdown.complete"})
                return
    body = json.dumps({"app": "fixture", "pid": os.getpid(), "path": scope["path"]}).encode()
    await send({"type": "http.response.start", "status": 200, "headers": [(b"content-type", b"application/json")]})
    await send({"type": "http.response.body", "body": body})
