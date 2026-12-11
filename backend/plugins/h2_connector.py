"""H2 SQL connection plugin."""

import os
import re
import sys
from pathlib import Path
from typing import Any

from app.plugins.parameters import BOOLEAN, Parameter

from app.plugins.dbapi import DbApiConnector


class H2Connector(DbApiConnector):
    connection_parameters = (Parameter("IFEXISTS", "Require an existing database", choices=BOOLEAN),)

    id = "h2"
    name = "H2"
    driver = "JayDeBeApi"
    module_name = "jaydebeapi"
    default_port = 9092

    def driver_jar(self) -> Path:
        return Path(os.environ.get("H2_JAR") or Path(sys.prefix) / "share/h2/h2.jar")

    def type_name(self, code: Any) -> str:
        for name in ("STRING", "TEXT", "BINARY", "NUMBER", "FLOAT", "DECIMAL", "DATE", "TIME", "DATETIME"):
            if code is getattr(self.api, name):
                return name
        return "unknown"

    def availability(self) -> str | None:
        reason = super().availability()
        if reason:
            return reason
        if not self.driver_jar().is_file():
            return "Install a JVM and set H2_JAR to the H2 JDBC driver JAR."
        import jpype
        try:
            jpype.getDefaultJVMPath()
        except jpype.JVMNotFoundException:
            return "Install a JVM matching the backend architecture and set JAVA_HOME."
        return None

    def connect(self, host: str, port: int, username: str, password: str, database: str, **driver_options: Any) -> Any:
        if not re.fullmatch(r"[a-zA-Z0-9._-]+|\[[a-fA-F0-9:]+\]", host) or not database or ";" in database:
            raise ValueError("Invalid H2 TCP host or database path.")
        url = f"jdbc:h2:tcp://{host}:{port}/{database}"
        if driver_options.get("IFEXISTS"):
            url += ";IFEXISTS=TRUE"
        return self.api.connect("org.h2.Driver", url,
                                [username, password], str(self.driver_jar()))


plugin = H2Connector()
