"""Redis connector, key browser and administration provider.

Unit tests use fake clients. Live checks run only with ``REDIS_LIVE_TEST=1`` and ``REDIS_HOST``/``REDIS_PORT``; optional
``REDIS_PASSWORD``, ``REDIS_ACL_USER``/``REDIS_ACL_PASSWORD`` and ``REDIS_TLS_PORT`` (a TLS listener whose certificate is
not trusted by this computer) enable the authentication and certificate checks.
"""

import os
import unittest
from base64 import b64encode
from threading import Lock
from unittest.mock import MagicMock, patch

from fastapi import FastAPI
from fastapi.testclient import TestClient
from redis import exceptions as redis_errors

from app.api.connections import create_connections_router
from app.api.sql import create_sql_router
from app.database.connection_store import ConnectionStore
from app.plugins.loader import load_plugins
from app.plugins.tls import VerifiedTLS
from plugins.redis_connector import RedisAdministration, RedisConnector, RedisKeyspace

INFO = {
    "server": {"redis_version": "7.4.1", "redis_mode": "standalone", "os": "Linux", "tcp_port": 6379, "uptime_in_seconds": 3600},
    "clients": {"connected_clients": 4, "blocked_clients": 0, "maxclients": 10000},
    "stats": {"total_commands_processed": 1200, "instantaneous_ops_per_sec": 3, "keyspace_hits": 90, "keyspace_misses": 10,
              "evicted_keys": 0, "expired_keys": 5, "rejected_connections": 0, "total_net_input_bytes": 4096,
              "total_net_output_bytes": 8192},
    "memory": {"used_memory": 1048576, "maxmemory": 0, "maxmemory_policy": "noeviction", "used_memory_rss": 2097152,
               "used_memory_peak": 1572864, "mem_fragmentation_ratio": 1.5},
    "keyspace": {"db0": {"keys": 10, "expires": 2, "avg_ttl": 0}, "db3": {"keys": 7, "expires": 0, "avg_ttl": 0}},
    "replication": {"role": "master", "connected_slaves": 1, "master_repl_offset": 5000,
                    "slave0": {"ip": "10.0.0.2", "port": 6379, "state": "online", "offset": 4200, "lag": 0}},
    "persistence": {"rdb_last_bgsave_status": "ok", "rdb_last_save_time": 1_700_000_000, "rdb_changes_since_last_save": 3,
                    "rdb_bgsave_in_progress": 0, "aof_enabled": 0, "aof_last_write_status": "ok"},
}


def fake_client(database: int = 3, denied: frozenset[str] = frozenset()) -> MagicMock:
    client = MagicMock()
    client.connection_pool.connection_kwargs = {"db": database}

    def info(section: str) -> dict:
        if section in denied:
            raise redis_errors.NoPermissionError("NOPERM this user has no permissions to run the 'info' command")
        return INFO[section]

    client.info.side_effect = info
    return client


def by_id(metrics: list) -> dict:
    return {metric.id: metric for metric in metrics}


class RedisConnectionTests(unittest.TestCase):
    def setUp(self) -> None:
        self.plugin = RedisConnector()

    def test_profile_database_must_be_a_logical_database_number(self) -> None:
        for valid in ("", "0", "15", "65535"):
            self.assertIsNone(self.plugin.database_error(valid), valid)
        for invalid in ("-1", "x", "1.5", "65536", "٣"):
            self.assertIsNotNone(self.plugin.database_error(invalid), invalid)

    def test_connect_uses_one_verified_connection_and_closes_it_on_failure(self) -> None:
        with patch("plugins.redis_connector.redis.Redis") as client_class:
            client = client_class.return_value
            self.assertIs(self.plugin.connect("cache", 6380, "reader", "secret", "2", tls=VerifiedTLS("ca.pem"), connect_timeout=3), client)
            options = client_class.call_args.kwargs
            self.assertEqual((options["db"], options["username"], options["password"], options["socket_connect_timeout"]), (2, "reader", "secret", 3))
            self.assertTrue(options["single_connection_client"] and options["ssl"] and options["ssl_check_hostname"])
            self.assertEqual((options["ssl_cert_reqs"], options["ssl_ca_certs"]), ("required", "ca.pem"))
            client.ping.assert_called_once()

            client_class.reset_mock()
            self.plugin.connect("cache", 6379, "", "", "")
            options = client_class.call_args.kwargs
            self.assertEqual((options["db"], options["username"], options["password"]), (0, None, None))
            self.assertNotIn("ssl", options)

            client.ping.side_effect = redis_errors.AuthenticationError("invalid username-password pair or user is disabled.")
            with self.assertRaises(redis_errors.AuthenticationError):
                self.plugin.connect("cache", 6379, "", "wrong", "")
            client.close.assert_called_once()
        with self.assertRaises(ValueError):
            self.plugin.connect("cache", 6379, "", "", "abc")

    def test_errors_are_described_without_driver_internals(self) -> None:
        message = lambda error: self.plugin.error_details(error)["message"]  # noqa: E731
        self.assertIn("Authentication failed", message(redis_errors.AuthenticationError("invalid username-password pair")))
        self.assertIn("Authentication failed", message(redis_errors.ResponseError("WRONGPASS invalid username-password pair")))
        self.assertIn("does not exist", message(redis_errors.ResponseError("ERR DB index is out of range")))
        self.assertIsNone(self.plugin.error_details(RuntimeError("foreign")))
        self.assertEqual(self.plugin.metadata_failure(redis_errors.NoPermissionError("NOPERM")), "unauthorized")
        self.assertEqual(self.plugin.metadata_failure(redis_errors.ConnectionError("gone")), "disconnected")

    def test_plugin_advertises_native_commands_instead_of_sql(self) -> None:
        described = self.plugin.to_json()
        self.assertEqual((described["sql"], described["keyspace"], described["sqlDialect"], described["schemaBrowser"]), (False, True, None, False))
        self.assertEqual((described["defaultPort"], described["watermark"], described["tlsMode"]), (6379, "redis", "configurable"))

    def test_saved_profile_rejects_an_invalid_database_index(self) -> None:
        store = MagicMock(spec=ConnectionStore)
        app = FastAPI()
        app.include_router(create_connections_router(store, load_plugins()))
        with TestClient(app) as client:
            body = {"name": "Cache", "type": "redis", "host": "cache", "port": 6379, "username": "", "database": "sixteen"}
            response = client.post("/api/connections", json=body)
            self.assertEqual(response.status_code, 422)
            self.assertIn("logical database", response.json()["detail"])
            store.add.assert_not_called()
            self.assertEqual(client.post("/api/connections", json={**body, "database": "4"}).status_code, 201)


class RedisKeyspaceTests(unittest.TestCase):
    def test_scan_continues_through_empty_batches_and_stops_at_the_end(self) -> None:
        client = MagicMock()
        client.scan.side_effect = [(17, []), (9, [b"a"]), (0, [b"a", b"b"])]
        batch = RedisKeyspace().scan(client, "0", b"user:*", 100)
        self.assertEqual((batch.cursor, batch.keys), ("0", [b"a", b"a", b"b"]))
        self.assertEqual(client.scan.call_args_list[0].args, (0,))
        self.assertEqual(client.scan.call_args_list[0].kwargs, {"match": b"user:*", "count": 100})

    def test_scan_is_bounded_per_request(self) -> None:
        client = MagicMock()
        client.scan.return_value = (5, [])
        batch = RedisKeyspace().scan(client, "5", None, 10)
        self.assertEqual((batch.cursor, batch.keys, client.scan.call_count), ("5", [], 8))

    def test_describe_reports_type_ttl_and_keys_that_expired_meanwhile(self) -> None:
        client = MagicMock()
        client.type.return_value, client.pttl.return_value = b"hash", 1500
        details = RedisKeyspace().describe(client, b"k")
        self.assertEqual((details.exists, details.type, details.ttl_ms), (True, "hash", 1500))
        client.pttl.return_value = -1
        self.assertIsNone(RedisKeyspace().describe(client, b"k").ttl_ms)
        client.type.return_value, client.pttl.return_value = b"string", -2
        self.assertFalse(RedisKeyspace().describe(client, b"k").exists)


class RedisAdministrationTests(unittest.TestCase):
    def test_overview_labels_server_and_logical_database_scope(self) -> None:
        metrics = by_id(RedisAdministration().read(fake_client(database=3), "cache-overview"))
        self.assertEqual(metrics["redis_version"].value, "7.4.1")
        self.assertEqual((metrics["db.keys"].value, metrics["db.keys"].scope), (7, "Logical database 3"))
        self.assertEqual((metrics["keys.total"].value, metrics["keys.total"].scope), (17, "All logical databases"))
        self.assertEqual(metrics["connected_clients"].scope, "Server")

    def test_restricted_sections_keep_other_figures_and_are_not_asked_again(self) -> None:
        administration = RedisAdministration()
        client = fake_client(denied=frozenset({"stats", "keyspace"}))
        for _ in range(3):
            metrics = by_id(administration.read(client, "dashboard"))
        self.assertIn("not permitted", metrics["total_commands_processed"].restriction)
        self.assertIn("not permitted", metrics["hit_ratio"].restriction)
        self.assertIn("not permitted", metrics["db.keys"].restriction)
        self.assertEqual(metrics["used_memory"].value, 1048576)
        asked = [call.args[0] for call in client.info.call_args_list]
        self.assertEqual(asked.count("stats"), 1)
        self.assertEqual(asked.count("memory"), 3)
        # A reconnect is a new connection, which rediscovers what it may read.
        fresh = fake_client(denied=frozenset({"stats"}))
        administration.read(fresh, "dashboard")
        self.assertIn("stats", [call.args[0] for call in fresh.info.call_args_list])

    def test_dashboard_series_types_and_replication_gap(self) -> None:
        metrics = by_id(RedisAdministration().read(fake_client(), "dashboard"))
        self.assertEqual(metrics["total_commands_processed"].kind, "counter")
        self.assertEqual(metrics["used_memory"].kind, "gauge")
        self.assertEqual((metrics["hit_ratio"].kind, metrics["hit_ratio"].parts), ("ratio", ("keyspace_hits", "keyspace_misses")))
        self.assertNotIn("maxmemory", metrics)  # No limit configured.
        self.assertEqual(metrics["repl_gap"].value, 800)

    def test_persistence_page(self) -> None:
        metrics = by_id(RedisAdministration().read(fake_client(), "persistence-replication"))
        self.assertEqual(metrics["rdb_last_bgsave_status"].value, "ok")
        self.assertTrue(metrics["rdb_last_save_time"].value.startswith("2023-11-14"))
        self.assertEqual(metrics["aof_enabled"].value, "Disabled")
        self.assertEqual(metrics["connected_slaves"].value, 1)

    def test_slow_commands_omit_argument_values(self) -> None:
        client = fake_client()
        client.execute_command.return_value = [[7, 1_700_000_000, 25000, [b"set", b"session:1", b"secret-token"], b"10.0.0.9:5000", b"api"],
                                               [6, 1_699_999_000, 12000, [b"keys", b"*"]]]
        table = RedisAdministration().read(client, "slow-commands")
        self.assertEqual(client.execute_command.call_args.args, ("SLOWLOG", "GET", 129))
        self.assertEqual(table.rows[0][3:], ["SET", 2, "10.0.0.9:5000", "api"])
        self.assertEqual(table.rows[1][3:], ["KEYS", 1, None, None])
        self.assertNotIn("secret-token", repr(table))

    def test_client_list_is_bounded_and_may_be_denied(self) -> None:
        client = fake_client()
        client.client_list.return_value = [{"id": str(i), "addr": "10.0.0.1:1", "name": "", "user": "default", "db": "0",
                                            "age": "5", "idle": "1", "cmd": "get"} for i in range(250)]
        table = RedisAdministration().read(client, "clients")
        self.assertEqual((len(table.rows), table.truncated, table.rows[0][0], table.rows[0][2]), (200, True, 0, None))
        client.client_list.side_effect = redis_errors.NoPermissionError("NOPERM")
        denied = RedisAdministration().read(client, "clients")
        self.assertEqual(denied.rows, [])
        self.assertIn("CLIENT LIST", denied.scope)


class RedisSessionApiTests(unittest.TestCase):
    def setUp(self) -> None:
        manager = MagicMock()
        self.session = manager.get.return_value
        self.session.closed = False
        self.session.lock = Lock()
        self.session.plugin = RedisConnector()
        self.session.connection = fake_client()
        app = FastAPI()
        app.include_router(create_sql_router(manager))
        self.client = TestClient(app)
        self.addCleanup(self.client.close)

    def test_sql_endpoints_refuse_redis_sessions(self) -> None:
        response = self.client.post("/api/sessions/s/execute", json={"sql": "SELECT 1"})
        self.assertEqual(response.status_code, 400)
        self.assertIn("do not run SQL", response.json()["detail"])
        body = {"sql": "SELECT 1", "timeColumn": "t"}
        self.assertEqual(self.client.post("/api/sessions/s/time-series", json=body).status_code, 400)
        self.session.connection.execute_command.assert_not_called()

    def test_scan_and_describe_carry_binary_keys_structurally(self) -> None:
        self.session.connection.scan.return_value = (0, [b"user:1", b"\xff\x00bin"])
        response = self.client.post("/api/sessions/s/keyspace/scan", json={"cursor": "0", "match": "user:*", "count": 50})
        body = response.json()
        self.assertEqual((body["cursor"], body["done"]), ("0", True))
        self.assertEqual(body["keys"][1], {"id": b64encode(b"\xff\x00bin").decode(), "name": "\\xff\x00bin"})
        self.assertEqual(self.session.connection.scan.call_args.kwargs["match"], b"user:*")
        self.session.connection.type.return_value, self.session.connection.pttl.return_value = b"list", -1
        details = self.client.post("/api/sessions/s/keyspace/key", json={"key": body["keys"][1]["id"]}).json()
        self.assertEqual((details["exists"], details["type"], details["ttlMs"]), (True, "list", None))
        self.session.connection.type.assert_called_with(b"\xff\x00bin")
        self.assertFalse(self.session.lock.locked())

    def test_keyspace_requests_are_validated_and_errors_classified(self) -> None:
        self.assertEqual(self.client.post("/api/sessions/s/keyspace/scan", json={"cursor": "-1"}).status_code, 422)
        self.assertEqual(self.client.post("/api/sessions/s/keyspace/scan", json={"count": 100000}).status_code, 422)
        self.assertEqual(self.client.post("/api/sessions/s/keyspace/key", json={"key": "not base64!"}).status_code, 422)
        self.session.connection.scan.side_effect = redis_errors.NoPermissionError("NOPERM scan")
        self.assertEqual(self.client.post("/api/sessions/s/keyspace/scan", json={}).status_code, 403)
        self.session.connection.scan.side_effect = redis_errors.ConnectionError("closed")
        self.assertEqual(self.client.post("/api/sessions/s/keyspace/scan", json={}).status_code, 503)
        self.session.closed = True
        self.assertEqual(self.client.post("/api/sessions/s/keyspace/scan", json={}).status_code, 404)
        self.assertFalse(self.session.lock.locked())

    def test_sql_sessions_have_no_key_browser(self) -> None:
        from plugins.mysql_connector import MySqlConnector
        self.session.plugin = MySqlConnector()
        self.assertEqual(self.client.post("/api/sessions/s/keyspace/scan", json={}).status_code, 404)

    def test_administration_catalog_and_live_page(self) -> None:
        catalog = self.client.get("/api/sessions/s/administration").json()
        self.assertEqual(catalog[0]["id"], "cache-overview")
        self.assertIn("live", {page["kind"] for page in catalog})
        sample = self.client.get("/api/sessions/s/administration/pages/dashboard").json()
        ratio = next(metric for metric in sample["metrics"] if metric["id"] == "hit_ratio")
        self.assertEqual((ratio["kind"], ratio["parts"]), ("ratio", ["keyspace_hits", "keyspace_misses"]))


@unittest.skipUnless(os.getenv("REDIS_LIVE_TEST") == "1", "Set REDIS_LIVE_TEST=1 and REDIS_HOST to test against Redis.")
class RedisLiveTests(unittest.TestCase):
    host = os.getenv("REDIS_HOST", "127.0.0.1")
    port = int(os.getenv("REDIS_PORT", "6379"))
    password = os.getenv("REDIS_PASSWORD", "")

    def connect(self, username: str = "", password: str | None = None, database: str = "", **options) -> object:
        return RedisConnector().connect(self.host, options.pop("port", self.port), username,
                                        self.password if password is None else password, database, **options)

    def test_ping_keyspace_and_overview(self) -> None:
        client = self.connect(database="1")
        try:
            client.set(b"sql-studio:test", b"1", px=60000)
            batch = RedisKeyspace().scan(client, "0", b"sql-studio:*", 100)
            self.assertIn(b"sql-studio:test", batch.keys)
            self.assertEqual(RedisKeyspace().describe(client, b"sql-studio:test").type, "string")
            metrics = by_id(RedisAdministration().read(client, "cache-overview"))
            self.assertEqual(metrics["db.keys"].scope, "Logical database 1")
        finally:
            client.delete(b"sql-studio:test")
            RedisConnector().close(client)

    def test_invalid_credentials_and_database_index(self) -> None:
        plugin = RedisConnector()
        if self.password:
            with self.assertRaises(redis_errors.RedisError) as raised:
                self.connect(password=self.password + "-wrong")
            self.assertIn("Authentication failed", plugin.error_details(raised.exception)["message"])
        with self.assertRaises(redis_errors.ResponseError) as raised:
            self.connect(database="65535")
        self.assertIn("does not exist", plugin.error_details(raised.exception)["message"])

    @unittest.skipUnless(os.getenv("REDIS_ACL_USER"), "Set REDIS_ACL_USER and REDIS_ACL_PASSWORD for named-user authentication.")
    def test_named_user(self) -> None:
        client = self.connect(os.environ["REDIS_ACL_USER"], os.getenv("REDIS_ACL_PASSWORD", ""))
        RedisConnector().close(client)

    @unittest.skipUnless(os.getenv("REDIS_TLS_PORT"), "Set REDIS_TLS_PORT to a TLS listener with an untrusted certificate.")
    def test_untrusted_certificate_is_rejected(self) -> None:
        with self.assertRaises(redis_errors.ConnectionError):
            self.connect(port=int(os.environ["REDIS_TLS_PORT"]), tls=VerifiedTLS())


if __name__ == "__main__":
    unittest.main()
