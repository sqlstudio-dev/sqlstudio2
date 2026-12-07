import unittest
from threading import RLock
from types import SimpleNamespace
from unittest.mock import Mock, patch

from app.plugins.loader import load_plugins
from app.services.sql_executor import execute_sql


class ConnectorTests(unittest.TestCase):
    def setUp(self) -> None:
        self.registry = load_plugins()

    def test_oracle_service_and_autocommit(self) -> None:
        plugin = self.registry.for_type("oracle")
        with patch.object(plugin, "api", Mock()) as api:
            connection = plugin.connect("db", 1522, "user", "password", "sales")
            api.connect.assert_called_once_with(host="db", port=1522, service_name="sales", user="user",
                                                password="password", tcp_connect_timeout=8)
            self.assertTrue(connection.autocommit)
            cursor = connection.cursor.return_value
            cursor.description = [("TOTAL", SimpleNamespace(name="DB_TYPE_NUMBER"))]
            cursor.fetchmany.side_effect = [[(12,)], []]
            session = SimpleNamespace(connection=connection, plugin=plugin, lock=RLock(), closed=False, result_limit=10)
            result = execute_sql(session, "SELECT 12 FROM dual")
            self.assertEqual(result["rows"], [[12]])
            self.assertEqual(result["columns"][0]["kind"], "number")
            cursor.nextset.assert_not_called()
            cursor.close.assert_called_once()

    def test_clickhouse_stream_and_session_lifetime(self) -> None:
        plugin = self.registry.for_type("clickhouse")
        with patch.object(plugin, "api", Mock()) as api:
            client = plugin.connect("db", 9440, "", "", "")
            self.assertTrue(api.Client.call_args.kwargs["secure"])
            client.execute.assert_called_once_with("SELECT 1")
            client.execute_iter.side_effect = [iter([[("n", "UInt64")], (1,), (2,)]), iter([])]
            session = SimpleNamespace(connection=client, plugin=plugin, lock=RLock(), closed=False, result_limit=1)
            result = execute_sql(session, "SELECT n FROM t")
            self.assertEqual((result["rows"], result["totalRows"]), ([[1]], 2))
            self.assertEqual(execute_sql(session, "CREATE TEMPORARY TABLE t (n UInt64)")["type"], "command")
            client.disconnect.assert_not_called()
            plugin.close(client)
            client.disconnect.assert_called_once()

    def test_clickhouse_failed_probe_closes_client(self) -> None:
        plugin = self.registry.for_type("clickhouse")
        with patch.object(plugin, "api", Mock()) as api:
            api.Client.return_value.execute.side_effect = OSError("unreachable")
            with self.assertRaises(OSError):
                plugin.connect("db", 9000, "", "", "")
            api.Client.return_value.disconnect.assert_called_once()

    def test_influx_database_and_token_headers(self) -> None:
        plugin = self.registry.for_type("influxdb")
        with patch.object(plugin, "api", Mock()) as api:
            plugin.connect("metrics.example", 443, "", "test-token", "telemetry")
            args, kwargs = api.connect.call_args
            self.assertEqual(args, ("grpc+tls://metrics.example:443",))
            self.assertEqual(kwargs["db_kwargs"]["adbc.flight.sql.rpc.call_header.database"], "telemetry")
            self.assertEqual(kwargs["db_kwargs"]["adbc.flight.sql.authorization_header"], "Bearer test-token")
            self.assertTrue(kwargs["autocommit"])
            plugin.connect("http://[::1]", 8181, "", "", "telemetry")
            self.assertEqual(api.connect.call_args.args, ("grpc://[::1]:8181",))
            with self.assertRaises(ValueError):
                plugin.connect("https://user:pass@db", 443, "", "", "telemetry")

    def test_influx_failed_first_read_closes_connection(self) -> None:
        plugin = self.registry.for_type("influxdb")
        with patch.object(plugin, "api", Mock()) as api:
            connection = api.connect.return_value
            cursor = connection.cursor.return_value
            cursor.fetchone.side_effect = OSError("flight unavailable")
            with self.assertRaises(OSError):
                plugin.connect("localhost", 8181, "", "", "studio")
            cursor.close.assert_called_once()
            connection.close.assert_called_once()

    def test_mariadb_profile_preserves_mysql_protocol_features(self) -> None:
        plugin = self.registry.for_type("mariadb")
        self.assertEqual((plugin.name, plugin.watermark, plugin.sql_dialect), ("MariaDB", "mariadb", "mysql"))
        self.assertTrue(plugin.migration_support())
        self.assertTrue(all(v["id"].startswith("mariadb-") for v in plugin.modeling_versions()))
