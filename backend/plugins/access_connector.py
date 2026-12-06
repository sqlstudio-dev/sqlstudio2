"""Microsoft Access SQL connection plugin."""

from pathlib import Path
from typing import Any

from app.plugins.dbapi import DbApiConnector


class AccessConnector(DbApiConnector):
    id = "access"
    name = "Microsoft Access"
    driver = "pyodbc"
    module_name = "pyodbc"
    default_port = 0

    odbc_driver = "Microsoft Access Driver (*.mdb, *.accdb)"

    def availability(self) -> str | None:
        reason = super().availability()
        if not reason and self.odbc_driver not in self.api.drivers():
            return "Install the Microsoft Access ODBC driver matching the backend architecture."
        return reason

    def connect(self, host: str, port: int, username: str, password: str, database: str) -> Any:
        def quote(value: str) -> str:
            if "\x00" in value:
                raise ValueError("Access connection fields cannot contain a null character.")
            if ";" in value or value.startswith("{") or value != value.strip():
                return "{" + value.replace("}", "}}") + "}"
            return value

        # ACE treats braces around an ordinary DBQ as part of the filename.
        settings = f"DRIVER={{{self.odbc_driver}}};DBQ={quote(str(Path(database).resolve()))};"
        if password:
            settings += f"PWD={quote(password)};"
        return self.api.connect(settings, autocommit=True, timeout=8)


plugin = AccessConnector()
