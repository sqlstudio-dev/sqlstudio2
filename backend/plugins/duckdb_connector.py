"""DuckDB SQL connection plugin."""

from pathlib import Path
from typing import Any

from app.plugins.parameters import BOOLEAN, Parameter

from app.plugins.dbapi import DbApiConnector


class DuckDBConnector(DbApiConnector):
    connection_parameters = (Parameter("read_only", "Read-only connection", choices=BOOLEAN),
                             Parameter("threads", "Worker threads", 1, 256),)

    id = "duckdb"
    name = "DuckDB"
    driver = "duckdb"
    module_name = "duckdb"
    default_port = 0

    def connect(self, host: str, port: int, username: str, password: str, database: str, **driver_options: Any) -> Any:
        path = ":memory:" if database == ":memory:" else str(Path(database).resolve())
        if "threads" in driver_options:
            driver_options["config"] = {"threads": driver_options.pop("threads")}
        return self.api.connect(database=path, **driver_options)

    def query_cursor(self, connection: Any) -> Any:
        # DuckDB cursor() opens a second connection with separate temporary objects.
        return connection


plugin = DuckDBConnector()
