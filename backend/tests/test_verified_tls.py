import ssl
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.api.connections import create_connections_router
from app.database.connection_store import ConnectionStore
from app.database.session_manager import ProfileChangedError, SessionManager
from app.plugins.loader import load_plugins
from app.plugins.tls import VerifiedTLS


class VerifiedTLSTests(unittest.TestCase):
    def test_edit_persistence_and_stale_reconnect(self) -> None:
        plugins = load_plugins()
        with tempfile.TemporaryDirectory() as directory:
            store = ConnectionStore(Path(directory) / "profiles.json")
            app = FastAPI()
            app.include_router(create_connections_router(store, plugins))
            payload = dict(name="db", type="postgresql", host="db.example", port=5432, database="db", username="reader")
            with TestClient(app) as client:
                tls = {"caFile": "private-ca.pem"}
                created = client.post("/api/connections", json={**payload, "tls": tls}).json()
                path = "/api/connections/" + created["id"]
                self.assertEqual(client.put(path, json=payload).json()["tls"], tls)
                self.assertEqual(ConnectionStore(store.path).get(created["id"]).tls, VerifiedTLS("private-ca.pem"))
                self.assertIsNone(client.put(path, json={**payload, "tls": None}).json()["tls"])
                with self.assertRaises(ProfileChangedError):
                    SessionManager(store, plugins).create(created["id"], "secret",
                        ("postgresql", "db.example", 5432, "reader", "db", "private-ca.pem"))
                for engine in ("h2", "sqlserver", "databricks"):
                    response = client.post("/api/connections", json={**payload, "type": engine, "tls": tls})
                    self.assertEqual(response.status_code, 422)

    def test_mysql_session_and_cancel_use_same_verified_context(self) -> None:
        plugin = load_plugins().for_type("mariadb")
        with patch("pymysql.connect") as connect:
            connection = plugin.connect("example", 3306, "user", "password", "db", tls=VerifiedTLS())
            context = connect.call_args.kwargs["ssl"]
            self.assertTrue(context.check_hostname)
            self.assertEqual(context.verify_mode, ssl.CERT_REQUIRED)
            connection.ctx = context
            plugin.cancel(connection, "example", 3306, "user", "password")
            self.assertIs(connect.call_args.kwargs["ssl"], context)

    def test_verified_driver_parameters(self) -> None:
        plugins = load_plugins()
        for engine in ("postgresql", "timescaledb", "questdb"):
            with self.subTest(engine=engine), patch("psycopg.connect") as connect:
                plugins.for_type(engine).connect("example", 5543, "user", "password", "db", tls=VerifiedTLS("ca.pem"))
                self.assertEqual(connect.call_args.kwargs["sslmode"], "verify-full")
                self.assertEqual(connect.call_args.kwargs["sslrootcert"], "ca.pem")
        clickhouse = plugins.for_type("clickhouse")
        with patch.object(clickhouse, "api", Mock()) as api:
            clickhouse.connect("example", 19000, "user", "password", "db", tls=VerifiedTLS("ca.pem"))
            kwargs = api.Client.call_args.kwargs
            self.assertTrue(kwargs["secure"] and kwargs["verify"] and kwargs["check_hostname"])
            self.assertEqual(kwargs["ca_certs"], "ca.pem")
        oracle = plugins.for_type("oracle")
        with patch.object(oracle, "api", Mock()) as api:
            oracle.connect("example", 2484, "user", "password", "db", tls=VerifiedTLS())
            kwargs = api.connect.call_args.kwargs
            self.assertEqual(kwargs["protocol"], "tcps")
            self.assertTrue(kwargs["ssl_server_dn_match"] and kwargs["ssl_context"].check_hostname)
        influx = plugins.for_type("influxdb")
        with patch.object(influx, "api", Mock()) as api:
            with self.assertRaises(ValueError):
                influx.connect("http://example", 443, "", "token", "db", tls=VerifiedTLS())
            api.connect.assert_not_called()
