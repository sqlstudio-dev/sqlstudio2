"""Oracle Database SQL connection plugin."""

from typing import Any

from app.plugins.parameters import Parameter

from app.plugins.tls import VerifiedTLS
from app.plugins.dbapi import DbApiConnector


class OracleConnector(DbApiConnector):
    connection_parameters = (Parameter("tcp_connect_timeout", "TCP connection timeout (seconds)", 1, 300),
                             Parameter("retry_count", "Connection retries", 0, 5),)

    tls_mode = "configurable"
    id = "oracle"
    name = "Oracle Database"
    module_name = "oracledb"
    driver = "oracledb"
    default_port = 1521
    watermark = "oracle"

    def connect(self, host: str, port: int, username: str, password: str, database: str, *, tls: VerifiedTLS | None = None,
                **driver_options: Any) -> Any:
        options = {"protocol": "tcps", "ssl_context": tls.context(), "ssl_server_dn_match": True} if tls else {}
        connection = self.api.connect(host=host, port=port, service_name=database, user=username,
                                      password=password, **{"tcp_connect_timeout": 8, **driver_options}, **options)
        connection.autocommit = True
        return connection


plugin = OracleConnector()
