import asyncio
import json
import re
import unittest
from unittest.mock import patch

from fastapi import FastAPI, Request
from fastapi.testclient import TestClient

from app.request_guard import (ALLOWED_ORIGINS, BODY_LIMITS, DEFAULT_BODY_LIMIT, MIB, RequestGuard, hosts_from_environment,
                               install_request_guard)
from app.services.mysql_restore import MAX_UPLOAD

API = "http://127.0.0.1:8000"
DEV_ORIGIN = "http://localhost:5173"
HOST_ORIGIN = "https://appassets.example"


def build_app(guard: bool = True) -> FastAPI:
    app = FastAPI()

    @app.get("/api/health")
    async def health() -> dict[str, str]:
        return {"status": "ok"}

    @app.post("/api/echo")
    async def echo(request: Request) -> dict[str, int]:
        return {"size": len(await request.body())}

    @app.post("/api/stream")
    async def stream(request: Request) -> dict[str, int]:
        size = 0
        async for chunk in request.stream():
            size += len(chunk)
        return {"size": size}

    if guard:
        install_request_guard(app)
    return app


async def call_asgi(app, headers: list[tuple[str, str]], chunks: list[bytes] = (), method: str = "POST",
                    path: str = "/api/stream", port: int = 8000) -> tuple[int, dict[str, str], bytes]:
    """Drive the ASGI app directly, so headers and body chunks are exactly as given."""
    scope = {"type": "http", "asgi": {"version": "3.0"}, "http_version": "1.1", "method": method, "scheme": "http", "path": path,
             "raw_path": path.encode(), "query_string": b"", "root_path": "", "server": ("127.0.0.1", port), "client": ("127.0.0.1", 1),
             "headers": [(name.lower().encode(), value.encode()) for name, value in headers]}
    pending = [{"type": "http.request", "body": chunk, "more_body": True} for chunk in chunks]
    pending.append({"type": "http.request", "body": b"", "more_body": False})
    sent: list[dict] = []

    async def receive():
        return pending.pop(0) if pending else {"type": "http.disconnect"}

    async def send(message):
        sent.append(message)

    await app(scope, receive, send)
    start = next(message for message in sent if message["type"] == "http.response.start")
    body = b"".join(message.get("body", b"") for message in sent if message["type"] == "http.response.body")
    return start["status"], {k.decode(): v.decode() for k, v in start["headers"]}, body


class HostAndOriginTests(unittest.TestCase):
    def setUp(self) -> None:
        self.client = TestClient(build_app(), base_url=API)
        self.addCleanup(self.client.close)

    def assert_rejected(self, response, status: int, *forbidden: str) -> None:
        self.assertEqual(response.status_code, status)
        self.assertEqual(list(response.json()), ["detail"])
        self.assertIsInstance(response.json()["detail"], str)
        for value in forbidden:
            self.assertNotIn(value, response.text)

    def test_loopback_hosts_pass_with_the_listening_port(self) -> None:
        for host in ("127.0.0.1:8000", "localhost:8000", "[::1]:8000", "LOCALHOST:8000"):
            with self.subTest(host=host):
                self.assertEqual(self.client.get("/api/health", headers={"Host": host}).status_code, 200)

    def test_default_port_is_implied_by_the_scheme(self) -> None:
        client = TestClient(build_app(), base_url="http://localhost")
        self.addCleanup(client.close)
        self.assertEqual(client.get("/api/health").status_code, 200)
        self.assertEqual(client.get("/api/health", headers={"Host": "localhost:80"}).status_code, 200)
        self.assertEqual(client.get("/api/health", headers={"Host": "localhost:8000"}).status_code, 400)

    def test_foreign_host_is_rejected_for_every_method(self) -> None:
        # DNS rebinding: the page's own host name resolves to 127.0.0.1.
        for host in ("evil.example:8000", "evil.example", "127.0.0.1.evil.example:8000", "localhost.evil.example:8000"):
            for method in ("GET", "POST", "OPTIONS"):
                with self.subTest(host=host, method=method):
                    response = self.client.request(method, "/api/health", headers={"Host": host})
                    self.assert_rejected(response, 400, host, "evil")

    def test_wrong_port_is_rejected(self) -> None:
        for host in ("127.0.0.1:9999", "localhost:80", "127.0.0.1", "[::1]:5173", "localhost:08000x", "localhost:0"):
            with self.subTest(host=host):
                self.assert_rejected(self.client.get("/api/health", headers={"Host": host}), 400, host)

    def test_malformed_host_is_rejected(self) -> None:
        for host in ("", " ", "[::1", "[evil]:8000", "local host:8000", "localhost:8000:1", "localhost:-1", "localhost:99999"):
            with self.subTest(host=host):
                self.assertEqual(self.client.get("/api/health", headers={"Host": host}).status_code, 400)

    def test_missing_and_repeated_host_are_rejected(self) -> None:
        app = build_app()
        status, _, body = asyncio.run(call_asgi(app, [], method="GET", path="/api/health"))
        self.assertEqual((status, json.loads(body)), (400, {"detail": "Invalid Host header."}))
        status, *_ = asyncio.run(call_asgi(app, [("Host", "127.0.0.1:8000"), ("Host", "127.0.0.1:8000")], method="GET", path="/api/health"))
        self.assertEqual(status, 400)

    def test_extra_hosts_come_from_configuration(self) -> None:
        guarded = FastAPI()
        guarded.add_middleware(RequestGuard, allowed_hosts=["Studio.Internal"])

        @guarded.get("/api/health")
        async def health() -> dict[str, str]:
            return {"status": "ok"}

        client = TestClient(guarded, base_url=API)
        self.addCleanup(client.close)
        self.assertEqual(client.get("/api/health", headers={"Host": "studio.internal:8000"}).status_code, 200)
        self.assertEqual(client.get("/api/health", headers={"Host": "studio.internal:81"}).status_code, 400)
        with patch.dict("os.environ", {"SQL_API_ALLOWED_HOSTS": " Studio.Internal, ,other "}):
            self.assertEqual(hosts_from_environment(), {"studio.internal", "other"})
        with patch.dict("os.environ", {}, clear=True):
            self.assertEqual(hosts_from_environment(), frozenset())

    def test_allowed_origins_pass_and_get_cors_headers(self) -> None:
        for origin in ALLOWED_ORIGINS:
            with self.subTest(origin=origin):
                response = self.client.get("/api/health", headers={"Origin": origin})
                self.assertEqual(response.status_code, 200)
                self.assertEqual(response.headers["access-control-allow-origin"], origin)

    def test_the_allowlist_is_the_dev_servers_and_the_windows_host(self) -> None:
        self.assertEqual(set(ALLOWED_ORIGINS), {"http://localhost:5173", "http://127.0.0.1:5173", "http://localhost:5174",
                                                "http://127.0.0.1:5174", "https://appassets.example"})

    def test_foreign_origin_is_rejected_for_every_method(self) -> None:
        origins = ("https://evil.example", "null", "http://localhost:5175", "http://localhost", "https://localhost:5173",
                   "http://127.0.0.1:5173.evil.example", "file://", "HTTP://LOCALHOST:5173", "")
        for origin in origins:
            for method in ("GET", "POST", "OPTIONS"):
                with self.subTest(origin=origin, method=method):
                    headers = {"Origin": origin, "Access-Control-Request-Method": "POST", "Access-Control-Request-Headers": "content-type"}
                    response = self.client.request(method, "/api/echo" if method == "POST" else "/api/health", headers=headers)
                    self.assert_rejected(response, 403, origin or "\0", "evil")
                    self.assertNotIn("access-control-allow-origin", response.headers)

    def test_own_loopback_origins_pass_for_the_listening_port_only(self) -> None:
        for origin in ("http://127.0.0.1:8000", "http://localhost:8000", "http://[::1]:8000"):
            with self.subTest(origin=origin):
                self.assertEqual(self.client.post("/api/echo", content=b"x", headers={"Origin": origin}).status_code, 200)
        for origin in ("http://127.0.0.1:8001", "http://localhost:9000", "https://127.0.0.1:8000", "http://evil.example:8000"):
            with self.subTest(origin=origin):
                self.assert_rejected(self.client.post("/api/echo", content=b"x", headers={"Origin": origin}), 403, "evil")

    def test_preflight_of_an_allowed_origin_is_answered_by_cors(self) -> None:
        headers = {"Origin": HOST_ORIGIN, "Access-Control-Request-Method": "POST", "Access-Control-Request-Headers": "content-type"}
        response = self.client.options("/api/echo", headers=headers)
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.headers["access-control-allow-origin"], HOST_ORIGIN)

    def test_preflight_with_foreign_host_is_rejected_even_for_an_allowed_origin(self) -> None:
        headers = {"Host": "evil.example:8000", "Origin": DEV_ORIGIN, "Access-Control-Request-Method": "POST"}
        response = self.client.options("/api/echo", headers=headers)
        self.assert_rejected(response, 400, "evil")

    def test_requests_without_origin_are_allowed(self) -> None:
        self.assertEqual(self.client.get("/api/health").status_code, 200)
        self.assertEqual(self.client.post("/api/echo", content=b"x").status_code, 200)
        for site in ("same-origin", "same-site", "none"):
            with self.subTest(site=site):
                self.assertEqual(self.client.get("/api/health", headers={"Sec-Fetch-Site": site}).status_code, 200)

    def test_cross_site_fetch_without_origin_is_rejected(self) -> None:
        for method in ("GET", "POST", "OPTIONS"):
            with self.subTest(method=method):
                response = self.client.request(method, "/api/health", headers={"Sec-Fetch-Site": "cross-site"})
                self.assert_rejected(response, 403, "cross-site")

    def test_allowed_origin_decides_when_fetch_metadata_is_present(self) -> None:
        # The development page is "same-site" for the API in real browsers; the Origin allowlist is authoritative.
        response = self.client.get("/api/health", headers={"Origin": DEV_ORIGIN, "Sec-Fetch-Site": "same-site"})
        self.assertEqual(response.status_code, 200)

    def test_host_is_checked_before_origin(self) -> None:
        response = self.client.get("/api/health", headers={"Host": "evil.example", "Origin": "https://evil.example"})
        self.assertEqual((response.status_code, response.json()["detail"]), (400, "Host not allowed."))


class BodyLimitTests(unittest.TestCase):
    def setUp(self) -> None:
        self.app = build_app()
        self.client = TestClient(self.app, base_url=API)
        self.addCleanup(self.client.close)

    def test_body_up_to_the_limit_is_accepted(self) -> None:
        response = self.client.post("/api/echo", content=b"x" * DEFAULT_BODY_LIMIT)
        self.assertEqual((response.status_code, response.json()), (200, {"size": DEFAULT_BODY_LIMIT}))

    def test_content_length_over_the_limit_is_rejected_without_reading(self) -> None:
        status, _, body = asyncio.run(call_asgi(self.app, [("Host", "127.0.0.1:8000"), ("Content-Length", str(DEFAULT_BODY_LIMIT + 1))]))
        self.assertEqual((status, json.loads(body)), (413, {"detail": "Request body is too large."}))
        response = self.client.post("/api/echo", content=b"x" * (DEFAULT_BODY_LIMIT + 1))
        self.assertEqual((response.status_code, response.json()), (413, {"detail": "Request body is too large."}))

    def test_invalid_content_length_is_rejected(self) -> None:
        for value in ("abc", "-1", "1e3", " "):
            with self.subTest(value=value):
                status, _, body = asyncio.run(call_asgi(self.app, [("Host", "127.0.0.1:8000"), ("Content-Length", value)]))
                self.assertEqual(status, 400)
                self.assertNotIn(value.strip() or "\0", body.decode())

    def test_chunked_body_over_the_limit_is_rejected(self) -> None:
        chunk = b"x" * (MIB // 2)
        headers = [("Host", "127.0.0.1:8000"), ("Transfer-Encoding", "chunked")]
        for path in ("/api/stream", "/api/echo"):  # a streaming handler and one that buffers the body
            with self.subTest(path=path):
                status, _, body = asyncio.run(call_asgi(self.app, headers, [chunk] * 9, path=path))
                self.assertEqual((status, json.loads(body)), (413, {"detail": "Request body is too large."}))

    def test_chunked_body_within_the_limit_is_accepted(self) -> None:
        chunk = b"x" * (MIB // 2)
        status, _, body = asyncio.run(call_asgi(self.app, [("Host", "127.0.0.1:8000")], [chunk] * 8))
        self.assertEqual((status, json.loads(body)), (200, {"size": 4 * MIB}))

    def test_a_larger_limit_applies_to_its_path_only(self) -> None:
        app = FastAPI()
        app.add_middleware(RequestGuard, default_body_limit=100, body_limits=[(r"/api/upload(/.*)?", 1000)])

        @app.post("/api/upload/{name}")
        async def upload(name: str, request: Request) -> dict[str, int]:
            return {"size": len(await request.body())}

        @app.post("/api/other")
        async def other(request: Request) -> dict[str, int]:
            return {"size": len(await request.body())}

        client = TestClient(app, base_url=API)
        self.addCleanup(client.close)
        self.assertEqual(client.post("/api/upload/a", content=b"x" * 1000).status_code, 200)
        self.assertEqual(client.post("/api/upload/a", content=b"x" * 1001).status_code, 413)
        self.assertEqual(client.post("/api/other", content=b"x" * 100).status_code, 200)
        self.assertEqual(client.post("/api/other", content=b"x" * 101).status_code, 413)
        chunks = [b"x" * 600, b"x" * 600]
        status, *_ = asyncio.run(call_asgi(app, [("Host", "127.0.0.1:8000")], chunks, path="/api/upload/a"))
        self.assertEqual(status, 413)
        status, *_ = asyncio.run(call_asgi(app, [("Host", "127.0.0.1:8000")], chunks[:1], path="/api/upload/a"))
        self.assertEqual(status, 200)

    def test_override_table_covers_the_large_endpoints(self) -> None:
        def limit(path: str) -> int:
            return next((value for pattern, value in BODY_LIMITS if re.fullmatch(pattern, path)), DEFAULT_BODY_LIMIT)

        self.assertEqual(limit("/api/sessions/abc/administration/restore"), MAX_UPLOAD)
        self.assertEqual(limit("/api/connections/import"), 24 * MIB)
        self.assertEqual(limit("/api/models/save"), 64 * MIB)
        self.assertEqual(limit("/api/migrations/projects/p1/save"), 256 * MIB)
        for path in ("/api/sessions/abc/execute", "/api/connections", "/api/health", "/api/sessions/abc/administration/restore/j/cancel",
                     "/api/modelsx"):
            self.assertEqual(limit(path), DEFAULT_BODY_LIMIT, path)

    def test_the_413_of_an_allowed_page_is_readable_by_that_page(self) -> None:
        response = self.client.post("/api/echo", content=b"x" * (DEFAULT_BODY_LIMIT + 1), headers={"Origin": DEV_ORIGIN})
        self.assertEqual(response.status_code, 413)
        self.assertEqual(response.headers["access-control-allow-origin"], DEV_ORIGIN)

    def test_websocket_connections_are_refused(self) -> None:
        sent: list[dict] = []

        async def run() -> None:
            async def receive():
                return {"type": "websocket.connect"}

            async def send(message):
                sent.append(message)

            scope = {"type": "websocket", "path": "/ws", "headers": [(b"host", b"127.0.0.1:8000")], "server": ("127.0.0.1", 8000)}
            await build_app()(scope, receive, send)

        asyncio.run(run())
        self.assertEqual(sent, [{"type": "websocket.close", "code": 1008}])


if __name__ == "__main__":
    unittest.main()
