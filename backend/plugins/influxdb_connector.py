"""InfluxDB 3 SQL connection plugin."""

import ssl
from ipaddress import ip_address
from typing import Any

from app.plugins.parameters import Parameter
from urllib.parse import urlsplit

from app.plugins.dbapi import DbApiConnector
from app.plugins.tls import VerifiedTLS


class InfluxDBConnector(DbApiConnector):
    connection_parameters = (Parameter("query_timeout", "Query timeout (seconds)", 1, 3600),
                             Parameter("fetch_timeout", "Fetch timeout (seconds)", 1, 3600),)

    tls_mode = "configurable"
    id = "influxdb"
    name = "InfluxDB 3"
    module_name = "adbc_driver_flightsql.dbapi"
    driver = "adbc-driver-flightsql and pyarrow"
    default_port = 8181
    watermark = "influxdb"

    def connect(self, host: str, port: int, username: str, password: str, database: str, *, tls: VerifiedTLS | None = None,
                **driver_options: Any) -> Any:
        # TLS by default. Local Core installations can explicitly select http://.
        endpoint = urlsplit(host if "://" in host else f"https://{host}")
        if (endpoint.scheme not in ("http", "https") or not endpoint.hostname or endpoint.username is not None
                or endpoint.port is not None or endpoint.path or endpoint.query or endpoint.fragment):
            raise ValueError("Enter a hostname with an optional http:// or https:// prefix and a separate port.")
        if tls is not None and endpoint.scheme != "https":
            raise ValueError("Verified TLS requires an HTTPS endpoint.")
        hostname = endpoint.hostname
        if ":" in hostname:
            hostname = f"[{ip_address(hostname)}]"
        scheme = "grpc+tls" if endpoint.scheme == "https" else "grpc"
        options = {"adbc.flight.sql.rpc.call_header.database": database, "adbc.flight.sql.rpc.timeout_seconds.query": "60"}
        for phase in ("query", "fetch"):
            key = f"{phase}_timeout"
            if key in driver_options:
                options[f"adbc.flight.sql.rpc.timeout_seconds.{phase}"] = str(driver_options[key])
        if tls and tls.caFile:
            roots = tls.context().get_ca_certs(binary_form=True)
            if not roots:
                raise ValueError("The selected file contains no trusted CA certificates.")
            options["adbc.flight.sql.client_option.tls_root_certs"] = "".join(ssl.DER_cert_to_PEM_cert(cert) for cert in roots)
        if password:
            options["adbc.flight.sql.authorization_header"] = f"Bearer {password}"
        return self.api.connect(f"{scheme}://{hostname}:{port}", db_kwargs=options, autocommit=True)


plugin = InfluxDBConnector()
