"""Snowflake SQL connection plugin."""

from typing import Any

from app.plugins.dbapi import DbApiConnector


class SnowflakeConnector(DbApiConnector):
    id = "snowflake"
    name = "Snowflake"
    driver = "snowflake-connector-python"
    module_name = "snowflake.connector"
    default_port = 443

    def type_name(self, code: Any) -> str:
        from snowflake.connector.constants import FIELD_ID_TO_NAME

        native = FIELD_ID_TO_NAME.get(code, "unknown")
        return "NUMBER" if native == "FIXED" else native

    def connect(self, host: str, port: int, username: str, password: str, database: str) -> Any:
        options = {"database": database} if database else {}
        return self.api.connect(account=host, port=port, user=username, password=password,
                                login_timeout=15, autocommit=True, **options)


plugin = SnowflakeConnector()
