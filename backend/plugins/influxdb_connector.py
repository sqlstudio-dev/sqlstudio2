"""InfluxDB 3 SQL connection plugin."""

from typing import Any

from ipaddress import ip_address
from urllib.parse import urlsplit

from app.plugins.dbapi import DbApiConnector


class InfluxDBConnector(DbApiConnector):
    id = "influxdb"
    name = "InfluxDB 3"
    module_name = "adbc_driver_flightsql.dbapi"
    driver = "adbc-driver-flightsql and pyarrow"
    default_port = 8181
    watermark = "influxdb"

    def connect(self, host: str, port: int, username: str, password: str, database: str) -> Any:
        # TLS by default. Local Core installations can explicitly select http://.
        endpoint = urlsplit(host if "://" in host else f"https://{host}")
        if (endpoint.scheme not in ("http", "https") or not endpoint.hostname or endpoint.username is not None
                or endpoint.port is not None or endpoint.path or endpoint.query or endpoint.fragment):
            raise ValueError("Enter a hostname with an optional http:// or https:// prefix and a separate port.")
        hostname = endpoint.hostname
        if ":" in hostname:
            hostname = f"[{ip_address(hostname)}]"
        scheme = "grpc+tls" if endpoint.scheme == "https" else "grpc"
        options = {"adbc.flight.sql.rpc.call_header.database": database, "adbc.flight.sql.rpc.timeout_seconds.query": "60"}
        if password:
            options["adbc.flight.sql.authorization_header"] = f"Bearer {password}"
        return self.api.connect(f"{scheme}://{hostname}:{port}", db_kwargs=options, autocommit=True)


plugin = InfluxDBConnector()
