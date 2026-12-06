"""Snowflake SQL connection plugin."""

from typing import Any

from app.plugins.parameters import Parameter

from app.plugins.dbapi import DbApiConnector


class SnowflakeConnector(DbApiConnector):
    connection_parameters = (Parameter("warehouse", "Warehouse"), Parameter("role", "Role"),
                             Parameter("schema", "Schema"), Parameter("network_timeout", "Network timeout (seconds)", 1, 3600),)

    tls_mode = "always"
    id = "snowflake"
    name = "Snowflake"
    driver = "snowflake-connector-python"
    module_name = "snowflake.connector"
    default_port = 443

    def type_name(self, code: Any) -> str:
        from snowflake.connector.constants import FIELD_ID_TO_NAME

        native = FIELD_ID_TO_NAME.get(code, "unknown")
        return "NUMBER" if native == "FIXED" else native

    def connect(self, host: str, port: int, username: str, password: str, database: str, **driver_options: Any) -> Any:
        options = {"database": database} if database else {}
        return self.api.connect(account=host, port=port, user=username, password=password,
                                login_timeout=15, autocommit=True, **options, **driver_options)


plugin = SnowflakeConnector()
