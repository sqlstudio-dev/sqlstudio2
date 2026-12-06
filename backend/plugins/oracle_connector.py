"""Oracle Database SQL connection plugin."""

from typing import Any

from app.plugins.dbapi import DbApiConnector


class OracleConnector(DbApiConnector):
    id = "oracle"
    name = "Oracle Database"
    module_name = "oracledb"
    driver = "oracledb"
    default_port = 1521
    watermark = "oracle"

    def connect(self, host: str, port: int, username: str, password: str, database: str) -> Any:
        connection = self.api.connect(host=host, port=port, service_name=database, user=username,
                                      password=password, tcp_connect_timeout=8)
        connection.autocommit = True
        return connection


plugin = OracleConnector()
