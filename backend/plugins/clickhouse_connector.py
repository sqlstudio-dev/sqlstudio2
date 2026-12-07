"""ClickHouse SQL connection plugin."""

from collections.abc import Iterator
from itertools import islice
from typing import Any

from app.plugins.administration import AdministrationPage, AdministrationTable, Metric
from app.plugins.dbapi import DbApiConnector
from app.plugins.parameters import CONNECT_TIMEOUT, Parameter
from app.plugins.sql_administration import SqlCatalog, numeric, series, text
from app.plugins.tls import VerifiedTLS

#: UNKNOWN_IDENTIFIER, UNKNOWN_FUNCTION, UNKNOWN_TABLE, UNKNOWN_DATABASE (a system table this version or configuration lacks)
#: and ACCESS_DENIED.
NOT_READABLE = {46, 47, 60, 81, 497}
#: ACCESS_DENIED, UNKNOWN_USER, AUTHENTICATION_FAILED.
ACCESS_DENIED = {192, 497, 516}
NODE = "This node"
#: Bounds every administration query so a busy node cannot hold the session lock for long.
QUERY_SETTINGS = {"max_execution_time": 10}
SYSTEM_HINT = "This login cannot read {table}, or this server does not provide it."


def _not_readable(error: BaseException) -> bool:
    return getattr(error, "code", None) in NOT_READABLE


class ClickHouseCatalog(SqlCatalog):
    """Runs catalog queries through the native client, which has no DB-API cursor."""

    @staticmethod
    def rows(connection: Any, sql: str, params: Any = None, limit: int | None = None) -> list[tuple[Any, ...]]:
        rows = connection.execute(sql, params or None, settings=QUERY_SETTINGS)
        return [tuple(row) for row in (rows[:limit] if limit else rows)]


class ClickHouseAdministration:
    pages = (
        AdministrationPage("node-overview", "Node Overview", "Management", "metrics"),
        AdministrationPage("running-queries", "Running Queries", "Management", "table"),
        AdministrationPage("parts-merges", "Parts & Merges", "Storage", "table", (("parts-merges", "Active parts by table"), ("merges", "Running merges"))),
        AdministrationPage("replication-queues", "Replication Queues", "Storage", "table"),
        AdministrationPage("query-history", "Query History", "Performance", "table"),
        AdministrationPage("dashboard", "Dashboard", "Performance", "live"),
    )

    def __init__(self) -> None:
        self.catalog = ClickHouseCatalog(_not_readable)

    def read(self, connection: Any, page_id: str) -> list[Metric] | AdministrationTable:
        tables = {
            "running-queries": (("Query ID", "User", "Elapsed (seconds)", "Rows read", "Memory (bytes)", "Query"),
                                "SELECT query_id, user, round(elapsed, 1), read_rows, memory_usage, substring(query, 1, 1024) "
                                "FROM system.processes ORDER BY elapsed DESC LIMIT 201",
                                "Queries running on this node.", "system.processes"),
            "parts-merges": (("Database", "Table", "Active parts", "Rows", "Bytes on disk", "Last modified"),
                             "SELECT database, table, count(), sum(rows), sum(bytes_on_disk), max(modification_time) FROM system.parts "
                             "WHERE active GROUP BY database, table ORDER BY count() DESC LIMIT 201",
                             "Active data parts per table on this node. Many small parts indicate small inserts accumulating "
                             "faster than merges combine them.", "system.parts"),
            "merges": (("Database", "Table", "Elapsed (seconds)", "Progress (%)", "Source parts", "Result part", "Mutation"),
                       "SELECT database, table, round(elapsed, 1), round(progress * 100, 1), num_parts, result_part_name, is_mutation "
                       "FROM system.merges ORDER BY elapsed DESC LIMIT 201", "Merges and mutations running on this node.", "system.merges"),
            "replication-queues": (("Database", "Table", "Queued", "Part fetches", "Merges", "Oldest entry", "Most attempts", "Last error"),
                                   "SELECT database, table, count(), countIf(type = 'GET_PART'), countIf(type = 'MERGE_PARTS'), "
                                   "min(create_time), max(num_tries), substring(argMax(last_exception, num_tries), 1, 1024) "
                                   "FROM system.replication_queue GROUP BY database, table ORDER BY count() DESC LIMIT 201",
                                   "Queued replication work for replicated tables on this node. No rows means no replica is behind.",
                                   "system.replication_queue"),
            "query-history": (("Finished", "User", "Duration (ms)", "Rows read", "Rows returned", "Memory (bytes)", "Query"),
                              "SELECT event_time, user, query_duration_ms, read_rows, result_rows, memory_usage, substring(query, 1, 1024) "
                              "FROM system.query_log WHERE type = 'QueryFinish' AND event_date >= yesterday() "
                              "ORDER BY event_time DESC LIMIT 201",
                              "Queries finished on this node since yesterday. The server writes the log in batches, by default every "
                              "7.5 seconds, so the newest queries appear after a short delay.", "system.query_log"),
        }
        if page_id in tables:
            columns, sql, scope, source = tables[page_id]
            return self.catalog.table(connection, source, columns, sql, scope, SYSTEM_HINT.format(table=source))
        if page_id == "node-overview":
            return self.node_overview(connection)
        if page_id == "dashboard":
            return self.dashboard(connection)
        raise ValueError("Unknown administration page.")

    def node_overview(self, connection: Any) -> list[Metric]:
        version, uptime, host, zone, user, database = self.catalog.rows(
            connection, "SELECT version(), uptime(), hostName(), timezone(), currentUser(), currentDatabase()")[0]
        metrics = [Metric("Server version", text(version)), Metric("Host", text(host)), Metric("Uptime", numeric(uptime), "seconds"),
                   Metric("Time zone", text(zone)), Metric("User", text(user)), Metric("Default database", text(database))]
        current = self.catalog.optional(connection, "system.metrics", "SELECT metric, value FROM system.metrics "
                                        "WHERE metric IN ('Query', 'TCPConnection', 'HTTPConnection', 'Merge')")
        values = dict(current) if current is not None else None
        for key, label, unit in (("Query", "Running queries", "queries"), ("TCPConnection", "Native connections", "connections"),
                                 ("HTTPConnection", "HTTP connections", "connections"), ("Merge", "Running merges", "merges")):
            metrics.append(series(values, key, label, unit, "gauge", NODE, "", SYSTEM_HINT.format(table="system.metrics")))
        parts = self.catalog.optional(connection, "system.parts", "SELECT count(), sum(rows), sum(bytes_on_disk) FROM system.parts WHERE active")
        stored = dict(zip(("parts", "rows", "bytes"), parts[0])) if parts else None
        for key, label, unit in (("parts", "Active parts", "parts"), ("rows", "Stored rows", "rows"), ("bytes", "Data on disk", "bytes")):
            metrics.append(series(stored, key, label, unit, "gauge", "Tables visible to this login", "", SYSTEM_HINT.format(table="system.parts")))
        return metrics

    def dashboard(self, connection: Any) -> list[Metric]:
        events = self.catalog.optional(connection, "system.events", "SELECT event, value FROM system.events "
                                       "WHERE event IN ('InsertedRows', 'InsertQuery', 'SelectQuery', 'FailedQuery', 'MergedRows')")
        # Counters that never fired are absent from system.events; they are zero, not unavailable.
        counters = {"InsertedRows": 0, "InsertQuery": 0, "SelectQuery": 0, "FailedQuery": 0, "MergedRows": 0, **dict(events)} if events is not None else None
        parts = self.catalog.optional(connection, "system.parts", "SELECT count(), max(cnt) FROM (SELECT count() AS cnt FROM system.parts "
                                      "WHERE active GROUP BY database, table, partition_id)")
        merges = self.catalog.optional(connection, "system.merges", "SELECT count() FROM system.merges")
        queue = self.catalog.optional(connection, "system.replication_queue",
                                      "SELECT count(), if(count() = 0, 0, dateDiff('second', min(create_time), now())) FROM system.replication_queue")
        latency = self.catalog.optional(connection, "system.query_log",
                                        "SELECT quantilesExact(0.5, 0.95)(query_duration_ms), count() FROM system.query_log "
                                        "WHERE type = 'QueryFinish' AND event_time > now() - INTERVAL 5 MINUTE")
        storage = {"parts": parts[0][0], "largest": parts[0][1]} if parts else None
        backlog = {"merges": merges[0][0]} if merges else None
        replication = dict(zip(("depth", "oldest"), queue[0])) if queue else None
        durations = None
        if latency:
            quantiles, finished = latency[0]
            durations = {"p50": quantiles[0] if finished else None, "p95": quantiles[1] if finished else None, "finished": finished}
        hint = SYSTEM_HINT.format
        recent = "Queries finished on this node in the last 5 minutes"
        return [
            series(counters, "InsertedRows", "Inserted rows", "rows", "counter", NODE, "Ingestion", hint(table="system.events")),
            series(counters, "InsertQuery", "Insert queries", "queries", "counter", NODE, "Ingestion", hint(table="system.events")),
            series(storage, "parts", "Active parts", "parts", "gauge", "Tables visible to this login", "Ingestion", hint(table="system.parts")),
            series(storage, "largest", "Most parts in one partition", "parts", "gauge", "Tables visible to this login", "Ingestion",
                   hint(table="system.parts")),
            series(backlog, "merges", "Running merges", "merges", "gauge", NODE, "Merges", hint(table="system.merges")),
            series(counters, "MergedRows", "Merged rows", "rows", "counter", NODE, "Merges", hint(table="system.events")),
            series(replication, "depth", "Replication queue depth", "entries", "gauge", NODE, "Replication", hint(table="system.replication_queue")),
            series(replication, "oldest", "Oldest queued entry", "seconds", "gauge", NODE, "Replication", hint(table="system.replication_queue")),
            series(counters, "SelectQuery", "Select queries", "queries", "counter", NODE, "Queries", hint(table="system.events")),
            series(counters, "FailedQuery", "Failed queries", "queries", "counter", NODE, "Queries", hint(table="system.events")),
            series(durations, "p50", "Median duration", "ms", "gauge", recent, "Queries", hint(table="system.query_log")),
            series(durations, "p95", "95th percentile duration", "ms", "gauge", recent, "Queries", hint(table="system.query_log")),
        ]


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
    administration = ClickHouseAdministration()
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

    def metadata_failure(self, error: BaseException) -> str:
        if getattr(error, "code", None) in ACCESS_DENIED:
            return "unauthorized"
        if isinstance(error, (self.api.errors.NetworkError, self.api.errors.SocketTimeoutError, EOFError)):
            return "disconnected"
        return "failed"

    def error_details(self, error: BaseException) -> dict[str, Any] | None:
        if not isinstance(error, self.api.errors.Error):
            return None
        return {"message": str(error).split("Stack trace:", 1)[0].strip(),
                "code": error.code, "sqlState": None}


plugin = ClickHouseConnector()
