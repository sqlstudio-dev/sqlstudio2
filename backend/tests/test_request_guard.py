import asyncio
import json
import re
import unittest
from unittest.mock import patch

from fastapi import FastAPI, Request
from fastapi.testclient import TestClient

from app.desktop_credential import require_credential
from app.request_guard import (ALLOWED_ORIGINS, BODY_LIMITS, DEFAULT_BODY_LIMIT, MIB, RequestGuard,
                               body_limit_from_environment, hosts_from_environment, install_request_guard)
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
    (start,) = (message for message in sent if message["type"] == "http.response.start")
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

    def test_excessive_port_digits_are_rejected(self) -> None:
        response = self.client.get("/api/health", headers={"Host": "localhost:" + "9" * 4500})
        self.assertEqual((response.status_code, response.json()), (400, {"detail": "Invalid Host header."}))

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
        for origin in ("http://studio.internal:8000", API):
            headers = {"Host": "studio.internal:8000", "Origin": origin}
            self.assert_rejected(client.get("/api/health", headers=headers), 403, origin)
        with patch.dict("os.environ", {"SQL_API_ALLOWED_HOSTS": " Studio.Internal, ,other, [2001:DB8::1] "}):
            self.assertEqual(hosts_from_environment(), {"studio.internal", "other", "[2001:db8::1]"})
        with patch.dict("os.environ", {}, clear=True):
            self.assertEqual(hosts_from_environment(), frozenset())

    def test_invalid_allowed_host_stops_startup(self) -> None:
        for value in ("devbox:8000", "http://x", "::1", "[::1]:80", "[123]", "bad host", "*", "a..b", "a.-b"):
            with self.subTest(value=value), patch.dict("os.environ", {"SQL_API_ALLOWED_HOSTS": "devbox," + value}):
                with self.assertRaisesRegex(ValueError, "SQL_API_ALLOWED_HOSTS"):
                    install_request_guard(FastAPI())

    def test_allowed_origins_pass_and_get_cors_headers(self) -> None:
        for origin in ALLOWED_ORIGINS:
            with self.subTest(origin=origin):
                response = self.client.get("/api/health", headers={"Origin": origin})
                self.assertEqual(response.status_code, 200)
                self.assertEqual(response.headers["access-control-allow-origin"], origin)

    def test_the_allowlist_is_the_dev_servers_and_desktop_hosts(self) -> None:
        self.assertEqual(set(ALLOWED_ORIGINS), {"http://localhost:5173", "http://127.0.0.1:5173", "http://localhost:5174",
                                                "http://127.0.0.1:5174", "https://appassets.example", "sqlstudio://app"})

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

    def test_own_origin_matches_the_validated_loopback_host(self) -> None:
        for host in ("127.0.0.1:8000", "LOCALHOST:8000", "[::1]:8000"):
            with self.subTest(host=host):
                headers = {"Host": host, "Origin": f"http://{host.lower()}"}
                response = self.client.post("/api/echo", content=b"x", headers=headers)
                self.assertEqual(response.status_code, 200)
                self.assertNotIn("access-control-allow-origin", response.headers)

    def test_different_name_scheme_or_port_is_not_the_own_origin(self) -> None:
        for origin in ("http://[::1]:8000", "http://localhost:8000", "http://127.0.0.1:8001", "https://127.0.0.1:8000"):
            with self.subTest(origin=origin):
                headers = {"Origin": origin, "Sec-Fetch-Site": "cross-site"}
                self.assert_rejected(self.client.post("/api/echo", content=b"x", headers=headers), 403, origin)

    def test_own_origin_omits_only_the_scheme_default_port(self) -> None:
        for scheme, port in (("http", 80), ("https", 443), ("https", 8000)):
            with self.subTest(scheme=scheme, port=port):
                bare = f"{scheme}://localhost"
                explicit = f"{bare}:{port}"
                allowed, denied = (explicit, bare) if port == 8000 else (bare, explicit)
                with TestClient(build_app(), base_url=explicit) as client:
                    headers = {"Host": f"localhost:{port}", "Origin": allowed}
                    self.assertEqual(client.get("/api/health", headers=headers).status_code, 200)
                    headers["Origin"] = denied
                    self.assert_rejected(client.get("/api/health", headers=headers), 403, denied)

    def test_preflight_of_an_allowed_origin_is_answered_by_cors(self) -> None:
        headers = {"Origin": HOST_ORIGIN, "Access-Control-Request-Method": "POST", "Access-Control-Request-Headers": "content-type"}
        response = self.client.options("/api/echo", headers=headers)
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.headers["access-control-allow-origin"], HOST_ORIGIN)

    def test_desktop_preflight_and_credential_checks(self) -> None:
        credential = "a" * 32
        origin = "sqlstudio://app"
        with TestClient(require_credential(build_app(), credential), base_url=API) as client:
            response = client.options("/api/echo", headers={
                "Origin": origin,
                "Access-Control-Request-Method": "POST",
                "Access-Control-Request-Headers": "content-type, x-endless-credential",
            })
            self.assertEqual(response.status_code, 200)
            self.assertEqual(response.headers["access-control-allow-origin"], origin)
            self.assertIn("x-endless-credential", response.headers["access-control-allow-headers"].lower())

            refusal = client.post("/api/echo", headers={"Origin": origin})
            self.assertEqual(refusal.status_code, 401)
            self.assertEqual(refusal.headers["access-control-allow-origin"], origin)
            headers = {"Origin": origin, "X-Endless-Credential": credential}
            self.assertEqual(client.post("/api/echo", headers=headers).status_code, 200)
            headers["Origin"] = "sqlstudio://other"
            self.assert_rejected(client.post("/api/echo", headers=headers), 403)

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


class BodyLimitConfigurationTests(unittest.TestCase):
    def test_default_for_missing_or_blank_setting(self) -> None:
        self.assertEqual(DEFAULT_BODY_LIMIT, 16 * MIB)
        with patch.dict("os.environ", {}, clear=True):
            self.assertEqual(body_limit_from_environment(), DEFAULT_BODY_LIMIT)
        with patch.dict("os.environ", {"SQL_API_MAX_BODY_MB": "  "}):
            self.assertEqual(body_limit_from_environment(), DEFAULT_BODY_LIMIT)

    def test_whole_mib_values(self) -> None:
        for value, expected in (("1", 1), (" 32 ", 32), ("1024", 1024)):
            with self.subTest(value=value), patch.dict("os.environ", {"SQL_API_MAX_BODY_MB": value}):
                self.assertEqual(body_limit_from_environment(), expected * MIB)

    def test_invalid_setting_stops_installation(self) -> None:
        for value in ("0", "1025", "-1", "abc", "1.5", "１２", "9" * 4500):
            with self.subTest(value=value), patch.dict("os.environ", {"SQL_API_MAX_BODY_MB": value}):
                with self.assertRaisesRegex(ValueError, "SQL_API_MAX_BODY_MB.*1 to 1024"):
                    install_request_guard(FastAPI())

    def test_installed_guard_uses_configured_limit(self) -> None:
        with patch.dict("os.environ", {"SQL_API_MAX_BODY_MB": "1"}):
            app = build_app()
        headers = [("Host", "127.0.0.1:8000"), ("Content-Length", str(MIB + 1))]
        status, *_ = asyncio.run(call_asgi(app, headers))
        self.assertEqual(status, 413)

    def test_higher_default_raises_path_limit_and_preserves_streaming(self) -> None:
        app = FastAPI()
        app.add_middleware(RequestGuard, default_body_limit=5, body_limits=[("/upload", 3)])

        @app.post("/upload")
        async def upload(request: Request) -> list[int]:
            return [len(chunk) async for chunk in request.stream() if chunk]

        headers = [("Host", "127.0.0.1:8000")]
        chunks = [b"abc", b"de"]
        status, _, body = asyncio.run(call_asgi(app, headers, chunks, path="/upload"))
        self.assertEqual((status, json.loads(body)), (200, [3, 2]))
        status, *_ = asyncio.run(call_asgi(app, headers, chunks + [b"!"], path="/upload"))
        self.assertEqual(status, 413)


class BodyLimitTests(unittest.TestCase):
    def setUp(self) -> None:
        self.limit = 128
        self.app = build_app(guard=False)
        self.app.add_middleware(RequestGuard, default_body_limit=self.limit, body_limits=BODY_LIMITS)
        self.client = TestClient(self.app, base_url=API)
        self.addCleanup(self.client.close)

    def test_body_up_to_the_limit_is_accepted(self) -> None:
        response = self.client.post("/api/echo", content=b"x" * self.limit)
        self.assertEqual((response.status_code, response.json()), (200, {"size": self.limit}))

    def test_content_length_over_the_limit_is_rejected_without_reading(self) -> None:
        status, _, body = asyncio.run(call_asgi(self.app, [("Host", "127.0.0.1:8000"), ("Content-Length", str(self.limit + 1))]))
        self.assertEqual((status, json.loads(body)), (413, {"detail": "Request body is too large."}))
        response = self.client.post("/api/echo", content=b"x" * (self.limit + 1))
        self.assertEqual((response.status_code, response.json()), (413, {"detail": "Request body is too large."}))

    def test_invalid_content_length_is_rejected(self) -> None:
        for value in ("abc", "-1", "1e3", " "):
            with self.subTest(value=value):
                status, _, body = asyncio.run(call_asgi(self.app, [("Host", "127.0.0.1:8000"), ("Content-Length", value)]))
                self.assertEqual(status, 400)
                self.assertNotIn(value.strip() or "\0", body.decode())

    def test_excessive_content_length_digits_are_rejected(self) -> None:
        headers = [("Host", "127.0.0.1:8000"), ("Content-Length", "9" * 4500)]
        status, _, body = asyncio.run(call_asgi(self.app, headers))
        self.assertEqual((status, json.loads(body)), (400, {"detail": "Invalid Content-Length header."}))

    def test_chunked_limit_is_checked_before_a_handler_that_ignores_the_body(self) -> None:
        cancelled: list[str] = []

        @self.app.post("/api/sessions/{session_id}/cancel")
        async def cancel(session_id: str) -> None:
            cancelled.append(session_id)

        headers = [("Host", "127.0.0.1:8000"), ("Transfer-Encoding", "chunked"), ("Origin", DEV_ORIGIN)]
        path = "/api/sessions/test/cancel"
        chunks = [b"x" * self.limit, b"!"]
        status, response_headers, body = asyncio.run(call_asgi(self.app, headers, chunks, path=path))
        self.assertEqual((status, json.loads(body)), (413, {"detail": "Request body is too large."}))
        self.assertEqual(response_headers["access-control-allow-origin"], DEV_ORIGIN)
        self.assertEqual(cancelled, [])
        status, *_ = asyncio.run(call_asgi(self.app, headers, chunks[:1], path=path))
        self.assertEqual(status, 200)
        self.assertEqual(cancelled, ["test"])

    def test_chunked_body_over_the_limit_is_rejected(self) -> None:
        chunk = b"x" * (self.limit // 8)
        headers = [("Host", "127.0.0.1:8000"), ("Transfer-Encoding", "chunked")]
        for path in ("/api/stream", "/api/echo"):  # a streaming handler and one that buffers the body
            with self.subTest(path=path):
                status, _, body = asyncio.run(call_asgi(self.app, headers, [chunk] * 9, path=path))
                self.assertEqual((status, json.loads(body)), (413, {"detail": "Request body is too large."}))

    def test_chunked_body_within_the_limit_is_accepted(self) -> None:
        chunk = b"x" * (self.limit // 8)
        status, _, body = asyncio.run(call_asgi(self.app, [("Host", "127.0.0.1:8000")], [chunk] * 8))
        self.assertEqual((status, json.loads(body)), (200, {"size": self.limit}))

    def test_buffered_body_replays_once_then_forwards_disconnect(self) -> None:
        @self.app.post("/api/read")
        async def read(request: Request) -> dict[str, str]:
            data = await request.body()
            following = await request.receive()
            return {"body": data.decode(), "following": following["type"]}

        headers = [("Host", "127.0.0.1:8000"), ("Transfer-Encoding", "chunked")]
        status, _, body = asyncio.run(call_asgi(self.app, headers, [b"first", b"", b"second"], path="/api/read"))
        self.assertEqual((status, json.loads(body)), (200, {"body": "firstsecond", "following": "http.disconnect"}))

    def test_restore_upload_stays_streamed(self) -> None:
        path = "/api/sessions/test/administration/restore"

        @self.app.post(path)
        async def restore(request: Request) -> list[int]:
            return [len(chunk) async for chunk in request.stream() if chunk]

        headers = [("Host", "127.0.0.1:8000"), ("Transfer-Encoding", "chunked")]
        chunks = [b"x" * self.limit, b"y"]
        status, _, body = asyncio.run(call_asgi(self.app, headers, chunks, path=path))
        self.assertEqual((status, json.loads(body)), (200, [self.limit, 1]))

    def test_chunked_path_limit_replaces_the_body_parsers_error_response(self) -> None:
        app = FastAPI()
        app.add_middleware(RequestGuard, default_body_limit=4, body_limits=[("/upload", 8)])

        @app.post("/upload")
        async def upload(payload: dict[str, int]) -> dict[str, int]:
            return payload

        headers = [("Host", "127.0.0.1:8000"), ("Transfer-Encoding", "chunked"), ("Content-Type", "application/json")]
        chunks = [b'{"n":', b'123}']
        status, _, body = asyncio.run(call_asgi(app, headers, chunks, path="/upload"))
        self.assertEqual((status, json.loads(body)), (413, {"detail": "Request body is too large."}))
        status, _, body = asyncio.run(call_asgi(app, headers, [chunks[0], b'12}'], path="/upload"))
        self.assertEqual((status, json.loads(body)), (200, {"n": 12}))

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
        response = self.client.post("/api/echo", content=b"x" * (self.limit + 1), headers={"Origin": DEV_ORIGIN})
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
