"""ClickHouse SQL connection plugin."""

from collections.abc import Iterator
from itertools import islice
from typing import Any

from app.plugins.parameters import CONNECT_TIMEOUT, Parameter

from app.plugins.tls import VerifiedTLS
from app.plugins.dbapi import DbApiConnector


class ClickHouseCursor:
    """Expose native result blocks through the executor's bounded fetch interface."""

    def __init__(self, client: Any) -> None:
        self.client = client
        self.description: list[tuple[str, str]] = []
        self.rowcount = -1
        self.rows: Iterator[tuple[Any, ...]] = iter(())

    def execute(self, sql: str) -> None:
        self.rows = iter(self.client.execute_iter(sql, with_column_types=True))
        self.description = list(next(self.rows, ()))

    def fetchmany(self, size: int) -> list[tuple[Any, ...]]:
        return list(islice(self.rows, size))

    def close(self) -> None:
        # Consume the end-of-stream packet for commands with an empty header.
        for _ in self.rows:
            pass


class ClickHouseConnector(DbApiConnector):
    connection_parameters = (CONNECT_TIMEOUT, Parameter("send_receive_timeout", "Send/receive timeout (seconds)", 1, 3600),)

    tls_mode = "configurable"
    id = "clickhouse"
    name = "ClickHouse"
    module_name = "clickhouse_driver"
    driver = "clickhouse-driver"
    default_port = 9000
    watermark = "clickhouse"

    def query_cursor(self, connection: Any) -> Any:
        return ClickHouseCursor(connection)

    def connect(self, host: str, port: int, username: str, password: str, database: str, *, tls: VerifiedTLS | None = None,
                **driver_options: Any) -> Any:
        options = {"verify": True, "check_hostname": True, "ca_certs": tls.caFile or None} if tls else {}
        connection = self.api.Client(host=host, port=port, user=username or "default", password=password,
                                     database=database or "default", secure=tls is not None or port == 9440,
                                     **{"connect_timeout": 8, **driver_options}, **options)
        try:
            connection.execute("SELECT 1")
        except Exception:
            connection.disconnect()
            raise
        return connection

    def close(self, connection: Any) -> None:
        connection.disconnect()

    def error_details(self, error: BaseException) -> dict[str, Any] | None:
        if not isinstance(error, self.api.errors.Error):
            return None
        return {"message": str(error).split("Stack trace:", 1)[0].strip(),
                "code": error.code, "sqlState": None}


plugin = ClickHouseConnector()
