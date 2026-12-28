import json
import os
import runpy
import stat
import tempfile
import unittest
from pathlib import Path
from unittest.mock import DEFAULT, patch

from fastapi.testclient import TestClient

from app.desktop_credential import (CREDENTIAL, HEADER, credential_file, desktop_launch, require_credential,
                                    standalone_credential)


class ApiCredentialTests(unittest.TestCase):
    def setUp(self) -> None:
        self.directory = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.path = self.directory / "api-credential.json"
        self.enterContext(patch.dict(os.environ, {
            "ENDLESS_DATA_DIR": str(self.directory),
            "ENDLESS_CONNECTIONS_FILE": str(self.directory / "connection.json"),
            "ENDLESS_MIGRATIONS_DIR": str(self.directory / "migrations"),
            "ENDLESS_MODELING_FILE": str(self.directory / "modeling.json"),
            "ENDLESS_MODELS_DIR": str(self.directory / "models"),
        }, clear=True))
        self.enterContext(patch("app.database.connection_import.discover_connections_xml", return_value=None))

    def client(self) -> TestClient:
        module = runpy.run_module("app.main")
        self.addCleanup(module["data_dir_lock"].close)
        self.assertFalse(self.path.exists())
        return TestClient(module["app"], base_url="http://127.0.0.1:8000")

    def test_only_the_launch_credential_authorizes_the_api(self) -> None:
        with self.client() as client:
            record = json.loads(self.path.read_text(encoding="utf-8"))
            self.assertEqual(record["pid"], os.getpid())
            if os.name == "posix":
                self.assertEqual(stat.S_IMODE(self.path.stat().st_mode), 0o600)
            credential = record["credential"]
            self.assertIsNotNone(CREDENTIAL.fullmatch(credential))
            health = client.get("/api/health")
            self.assertEqual(health.status_code, 401)
            self.assertEqual(health.json(), {"detail": "Missing or invalid SQLStudio2 API credential."})
            for path in ("/api/connections", "/docs/", "/docs/extra", "/redoc"):
                self.assertEqual(client.get(path).status_code, 401, path)
            self.assertEqual(client.get("/api/health", headers={HEADER: "x" * 32}).status_code, 401)
            self.assertEqual(client.get("/api/health", headers={HEADER: credential}).status_code, 200)
            for path in ("/docs", "/docs/oauth2-redirect", "/openapi.json"):
                response = client.get(path)
                self.assertEqual(response.status_code, 200, path)
                self.assertNotIn(credential, response.text)
            schema = client.get("/openapi.json").json()
            self.assertEqual(schema["security"], [{"EndlessCredential": []}])
            self.assertEqual(schema["components"]["securitySchemes"]["EndlessCredential"],
                             {"type": "apiKey", "in": "header", "name": HEADER})
        self.assertFalse(self.path.exists())

    def test_desktop_uses_only_the_host_credential_and_ignores_the_environment(self) -> None:
        os.environ["SQL_API_NO_CREDENTIAL"] = "ignored-by-desktop"
        credential = "h" * 43
        with desktop_launch():
            client = self.client()
            require_credential(client.app, credential)
        with client:
            self.assertFalse(self.path.exists())
            self.assertEqual(client.get("/api/health").status_code, 401)
            self.assertEqual(client.get("/api/health", headers={HEADER: credential}).status_code, 200)
            for path in ("/docs", "/docs/oauth2-redirect", "/openapi.json"):
                self.assertEqual(client.get(path).status_code, 200, path)

    def test_shutdown_leaves_a_replaced_file_alone(self) -> None:
        for replacement in ({"pid": os.getpid() + 1, "credential": "a" * 32},
                            {"pid": os.getpid(), "credential": "b" * 32}):
            with credential_file(self.directory, "a" * 32):
                self.path.write_text(json.dumps(replacement), encoding="utf-8")
            self.assertEqual(json.loads(self.path.read_text(encoding="utf-8")), replacement)

    def test_windows_retries_temporary_sharing_violations(self) -> None:
        self.enterContext(patch("app.desktop_credential.sys.platform", "win32"))
        sleep = self.enterContext(patch("app.desktop_credential.time.sleep"))
        self.enterContext(patch("os.replace", wraps=os.replace, side_effect=[PermissionError, DEFAULT]))
        with credential_file(self.directory, "a" * 32):
            self.assertTrue(self.path.exists())
            self.enterContext(patch("os.unlink", wraps=os.unlink, side_effect=[PermissionError, DEFAULT]))
        self.assertFalse(self.path.exists())
        self.assertEqual(sleep.call_count, 2)

    def test_failed_publication_leaves_no_temporary_credential(self) -> None:
        with patch.object(Path, "replace", side_effect=PermissionError), self.assertRaises(PermissionError):
            with credential_file(self.directory, "a" * 32):
                self.fail("Startup must fail if the credential cannot be published.")
        self.assertEqual(list(self.directory.iterdir()), [])

    def test_opt_out_warns_and_skips_the_file(self) -> None:
        os.environ["SQL_API_NO_CREDENTIAL"] = "1"
        with self.assertLogs("app.desktop_credential", level="WARNING") as logs, self.client() as client:
            self.assertFalse(self.path.exists())
            health = client.get("/api/health")
            self.assertEqual(health.status_code, 200)
            self.assertEqual(health.json(), {"status": "ok"})
        self.assertIn("SQL_API_NO_CREDENTIAL=1", logs.output[0])

    def test_only_explicit_one_disables_authentication(self) -> None:
        for value in ("", "0"):
            os.environ["SQL_API_NO_CREDENTIAL"] = value
            self.assertIsNotNone(standalone_credential())
        for value in ("yes", "true", "2", " 1", " "):
            os.environ["SQL_API_NO_CREDENTIAL"] = value
            with self.subTest(value=value), self.assertRaisesRegex(ValueError, "SQL_API_NO_CREDENTIAL"):
                runpy.run_module("app.main")
