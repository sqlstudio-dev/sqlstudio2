"""SQLite SQL connection plugin."""

from typing import Any

from app.plugins.parameters import Parameter

from app.plugins.dbapi import DbApiConnector


class SQLiteConnector(DbApiConnector):
    connection_parameters = (Parameter("timeout", "Lock wait timeout (seconds)", 0, 300),
                             Parameter("cached_statements", "Cached statements", 0, 1024),)

    id = "sqlite"
    name = "SQLite"
    driver = "sqlite3"
    module_name = "sqlite3"
    default_port = 0

    def connect(self, host: str, port: int, username: str, password: str, database: str, **driver_options: Any) -> Any:
        # SqlSession serializes worker-thread access under its connection lock.
        return self.api.connect(database, isolation_level=None, check_same_thread=False, **driver_options)


plugin = SQLiteConnector()
