import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock, PropertyMock, patch

from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.api.connections import create_connections_router
from app.api.sql import create_sql_router
from app.database.connection_store import ConnectionStore
from app.database.session_manager import SessionManager
from app.plugins.loader import load_plugins


class ConnectionProfileTests(unittest.TestCase):
    def test_file_sessions_and_profile_edits(self) -> None:
        plugins = load_plugins()
        with tempfile.TemporaryDirectory() as directory:
            store = ConnectionStore(Path(directory) / "profiles.json")
            app = FastAPI()
            app.include_router(create_connections_router(store, plugins))
            app.include_router(create_sql_router(SessionManager(store, plugins)))
            with TestClient(app) as client:
                for engine in ("sqlite", "duckdb"):
                    with self.subTest(engine=engine):
                        db = str(Path(directory) / f"demo.{engine}")
                        payload = dict(name=engine, type=engine, database=db, host="localhost", port=0, username="")
                        self.assertEqual(client.post("/api/connections", json={**payload, "port": 42}).status_code, 422)
                        response = client.post("/api/connections", json=payload)
                        self.assertEqual(response.status_code, 201)
                        profile_id = response.json()["id"]
                        session_request = {"connectionId": profile_id, "expectedEndpoint": [engine, "localhost", 0, "", db]}
                        opened = client.post("/api/sessions", json=session_request)
                        self.assertEqual(opened.status_code, 200, opened.text)
                        session = "/api/sessions/" + opened.json()["sessionId"]
                        try:
                            for sql in ("CREATE TEMP TABLE t(n INTEGER)", "INSERT INTO t VALUES (42)"):
                                result = client.post(session + "/execute", json={"sql": sql}).json()
                                self.assertNotEqual(result["type"], "error", result)
                            edited = client.put("/api/connections/" + profile_id,
                                                json={**payload, "database": db + ".new", "name": "edited"})
                            self.assertEqual(edited.json()["id"], profile_id)
                            self.assertEqual(ConnectionStore(store.path).get(profile_id).name, "edited")
                            self.assertEqual(client.post("/api/sessions", json=session_request).status_code, 409)
                            result = client.post(session + "/execute", json={"sql": "SELECT n FROM t"})
                            self.assertEqual(result.json()["rows"], [[42]])
                        finally:
                            client.delete(session)

    def test_cloud_connection_fields(self) -> None:
        plugins = load_plugins()
        databricks = plugins.for_type("databricks")
        with patch.object(databricks, "api", Mock()) as api:
            databricks.connect("warehouse.example", 443, "", "test-token", "/sql/1.0/warehouses/test")
            api.connect.assert_called_once_with(server_hostname="warehouse.example", _port=443,
                                                access_token="test-token", http_path="/sql/1.0/warehouses/test")
        snowflake = plugins.for_type("snowflake")
        with patch.object(snowflake, "api", Mock()) as api:
            snowflake.connect("org-account", 443, "analyst", "test-password", "sales")
            api.connect.assert_called_once_with(account="org-account", port=443, user="analyst",
                                                password="test-password", database="sales", login_timeout=15, autocommit=True)

    def test_access_does_not_wrap_an_ordinary_path_in_braces(self) -> None:
        plugin = load_plugins().for_type("access")
        path = str(Path("example database.accdb").resolve())
        api = Mock()
        with patch.object(type(plugin), "api", new_callable=PropertyMock, return_value=api):
            plugin.connect("localhost", 0, "", "a;b", path)
            settings = api.connect.call_args.args[0]
            self.assertIn(f";DBQ={path};", settings)
            self.assertIn("PWD={a;b};", settings)
