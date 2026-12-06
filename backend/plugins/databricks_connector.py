"""Databricks SQL SQL connection plugin."""

from typing import Any

from app.plugins.dbapi import DbApiConnector


class DatabricksConnector(DbApiConnector):
    id = "databricks"
    name = "Databricks SQL"
    driver = "databricks-sql-connector"
    module_name = "databricks.sql"
    default_port = 443

    def connect(self, host: str, port: int, username: str, password: str, database: str) -> Any:
        return self.api.connect(server_hostname=host, http_path=database, access_token=password, _port=port)


plugin = DatabricksConnector()
