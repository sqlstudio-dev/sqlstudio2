"""SQLite SQL connection plugin."""

from typing import Any

from app.plugins.dbapi import DbApiConnector


class SQLiteConnector(DbApiConnector):
    id = "sqlite"
    name = "SQLite"
    driver = "sqlite3"
    module_name = "sqlite3"
    default_port = 0

    def connect(self, host: str, port: int, username: str, password: str, database: str) -> Any:
        # SqlSession serializes worker-thread access under its connection lock.
        return self.api.connect(database, isolation_level=None, check_same_thread=False)


plugin = SQLiteConnector()
