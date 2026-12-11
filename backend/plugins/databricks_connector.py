"""Databricks SQL SQL connection plugin."""

from typing import Any

from app.plugins.parameters import Parameter

from app.plugins.dbapi import DbApiConnector


class DatabricksConnector(DbApiConnector):
    connection_parameters = (Parameter("catalog", "Catalog"), Parameter("schema", "Schema"),)

    tls_mode = "always"
    id = "databricks"
    name = "Databricks SQL"
    driver = "databricks-sql-connector"
    module_name = "databricks.sql"
    default_port = 443

    def connect(self, host: str, port: int, username: str, password: str, database: str, **driver_options: Any) -> Any:
        return self.api.connect(server_hostname=host, http_path=database, access_token=password, _port=port, **driver_options)


plugin = DatabricksConnector()
