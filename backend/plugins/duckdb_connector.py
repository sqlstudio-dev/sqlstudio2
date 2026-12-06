"""DuckDB SQL connection plugin."""

from pathlib import Path
from typing import Any

from app.plugins.dbapi import DbApiConnector


class DuckDBConnector(DbApiConnector):
    id = "duckdb"
    name = "DuckDB"
    driver = "duckdb"
    module_name = "duckdb"
    default_port = 0

    def connect(self, host: str, port: int, username: str, password: str, database: str) -> Any:
        path = ":memory:" if database == ":memory:" else str(Path(database).resolve())
        return self.api.connect(database=path)

    def query_cursor(self, connection: Any) -> Any:
        # DuckDB cursor() opens a second connection with separate temporary objects.
        return connection


plugin = DuckDBConnector()
