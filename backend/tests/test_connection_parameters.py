import tempfile
import unittest
from pathlib import Path

from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.api.connections import create_connections_router
from app.api.sql import create_sql_router
from app.database.connection_store import ConnectionStore
from app.database.session_manager import SessionManager
from app.plugins.loader import load_plugins


class ConnectionParameterTests(unittest.TestCase):
    def test_edit_clear_and_apply_to_real_sessions(self) -> None:
        plugins = load_plugins()
        with tempfile.TemporaryDirectory() as directory:
            store = ConnectionStore(Path(directory) / "profiles.json")
            app = FastAPI()
            app.include_router(create_connections_router(store, plugins))
            app.include_router(create_sql_router(SessionManager(store, plugins)))
            with TestClient(app) as client:
                for engine, params, statement, expected in (
                    ("sqlite", {"timeout": "2"}, "PRAGMA busy_timeout", 2000),
                    ("duckdb", {"threads": "2"}, "SELECT current_setting('threads')", 2),
                ):
                    with self.subTest(engine=engine):
                        payload = dict(name=engine, type=engine, host="localhost", port=0, database=":memory:")
                        created = client.post("/api/connections", json={**payload, "parameters": params})
                        self.assertEqual(created.status_code, 201, created.text)
                        key = created.json()["id"]
                        path = f"/api/connections/{key}"
                        self.assertEqual(ConnectionStore(store.path).get(key).parameters, params)
                        self.assertEqual(client.put(path, json=payload).json()["parameters"], params)
                        request = {"connectionId": key, "expectedParameters": params}
                        opened = client.post("/api/sessions", json=request)
                        self.assertEqual(opened.status_code, 200, opened.text)
                        session = "/api/sessions/" + opened.json()["sessionId"]
                        try:
                            result = client.post(session + "/execute", json={"sql": statement}).json()
                            self.assertEqual(result["rows"], [[expected]])
                        finally:
                            client.delete(session)
                        self.assertEqual(client.put(path, json={**payload, "parameters": {}}).json()["parameters"], {})
                        self.assertEqual(client.post("/api/sessions", json=request).status_code, 409)

    def test_rejects_unknown_and_invalid_parameters_before_saving(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            app = FastAPI()
            store = ConnectionStore(Path(directory) / "profiles.json")
            app.include_router(create_connections_router(store, load_plugins()))
            payload = dict(name="mysql", type="mysql", host="localhost", port=3306)
            with TestClient(app) as client:
                for params in ({"password": "no"}, {"ssl_disabled": "true"}, {"charset": "unknown"},
                               {"read_timeout": "-1"}, {"write_timeout": "3601"}):
                    self.assertEqual(client.post("/api/connections", json={**payload, "parameters": params}).status_code, 422)
            self.assertFalse(store.list())
