# Copyright (c) 2026 dev4fun. All rights reserved.
#
# This program is free software; you can redistribute it and/or modify
# it under the terms of the GNU General Public License, version 2.0,
# as published by the Free Software Foundation.
#
# This program is designed to work with certain software (including
# but not limited to OpenSSL) that is licensed under separate terms, as
# designated in a particular file or component or in included license
# documentation.  The authors of MySQL hereby grant you an additional
# permission to link the program and your derivative works with the
# separately licensed software that they have either included with
# the program or referenced in the documentation.
# This program is distributed in the hope that it will be useful,  but
# WITHOUT ANY WARRANTY; without even the implied warranty of
# MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See
# the GNU General Public License, version 2.0, for more details.
#
# You should have received a copy of the GNU General Public License
# along with this program; if not, write to the Free Software Foundation, Inc.,
# 51 Franklin St, Fifth Floor, Boston, MA 02110-1301 USA

"""QuestDB connector using PGWire for SQL and native timestamp bucketing."""

from datetime import datetime, timezone
from typing import Any

from app.plugins.administration import AdministrationPage, AdministrationTable, Metric, bounded
from app.plugins.base import AGGREGATIONS, TimeSeriesQuerySpec, is_read_only_statement, strip_statement
from app.plugins.parameters import CONNECT_TIMEOUT
from app.plugins.pgwire import PgWireConnector, literal, psycopg, quote
from app.plugins.sql_administration import SqlCatalog, numeric, text
from app.plugins.tls import VerifiedTLS

WAL_LIMIT = 500
#: Partition summaries cost one query per table, so only the first tables are summarised.
PARTITIONED_TABLE_LIMIT = 50
WAL_HINT = "This QuestDB version or login cannot read wal_tables()."


def _not_readable(error: BaseException) -> bool:
    # QuestDB reports unknown functions and other catalog errors without a specific SQLSTATE; a broken connection stays an error.
    return psycopg is not None and isinstance(error, psycopg.Error) and not isinstance(error, (psycopg.OperationalError, psycopg.InterfaceError))


def _first(record: dict[str, Any], *names: str) -> Any:
    return next((record[name] for name in names if name in record), None)


def _truthy(value: Any) -> bool:
    return value is True or str(value).lower() in {"true", "t", "1"}


def _wal_row(record: dict[str, Any]) -> list[Any]:
    writer, sequencer = numeric(_first(record, "writerTxn")), numeric(_first(record, "sequencerTxn"))
    gap = sequencer - writer if writer is not None and sequencer is not None else None
    error = " ".join(str(part) for part in (_first(record, "errorTag"), _first(record, "errorMessage")) if part)
    return [text(_first(record, "name", "table_name")), _truthy(_first(record, "suspended")), writer, sequencer, gap, error or None]


class QuestDbAdministration:
    pages = (
        AdministrationPage("ingestion-wal", "Ingestion & WAL", "Ingestion", "table"),
        AdministrationPage("suspended-tables", "Suspended Tables", "Ingestion", "table"),
        AdministrationPage("partitions", "Partitions", "Storage", "table"),
        AdministrationPage("dashboard", "Dashboard", "Performance", "live"),
    )
    wal_columns = ("Table", "Suspended", "Writer transaction", "Sequencer transaction", "Pending transactions", "Error")

    def __init__(self) -> None:
        self.catalog = SqlCatalog(_not_readable)

    def _wal(self, connection: Any) -> list[list[Any]] | None:
        records = self.catalog.optional_records(connection, "wal_tables", "SELECT * FROM wal_tables()", WAL_LIMIT + 1)
        return None if records is None else [_wal_row(record) for record in records]

    def read(self, connection: Any, page_id: str) -> list[Metric] | AdministrationTable:
        if page_id in {"ingestion-wal", "suspended-tables"}:
            rows = self._wal(connection)
            if rows is None:
                return AdministrationTable(self.wal_columns, [], WAL_HINT, False)
            if page_id == "suspended-tables":
                return bounded(self.wal_columns, [row for row in rows if row[1]],
                               "WAL tables whose apply job stopped after an error. Their new writes stay invisible until resumed.", WAL_LIMIT)
            return bounded(self.wal_columns, sorted(rows, key=lambda row: -(row[4] or 0)),
                           "Pending transactions are committed to the WAL but not yet applied to the table, so not yet visible "
                           "to queries. A growing number means the table is falling behind.", WAL_LIMIT)
        if page_id == "partitions":
            return self.partitions(connection)
        if page_id == "dashboard":
            return self.dashboard(connection)
        raise ValueError("Unknown administration page.")

    def partitions(self, connection: Any) -> AdministrationTable:
        columns = ("Table", "Partitioning", "Partitions", "Rows", "Disk size (bytes)", "Oldest data", "Newest data")
        tables = self.catalog.optional_records(connection, "tables", "SELECT * FROM tables()")
        if tables is None:
            return AdministrationTable(columns, [], "This QuestDB version or login cannot list tables().", False)
        partitioned = sorted((str(_first(t, "table_name", "name")), str(_first(t, "partitionBy"))) for t in tables
                             if str(_first(t, "partitionBy") or "NONE").upper() != "NONE")
        rows = []
        for name, partitioning in partitioned[:PARTITIONED_TABLE_LIMIT]:
            summary = self.catalog.optional(connection, "table_partitions",
                                            "SELECT count(), sum(numRows), sum(diskSize), min(minTimestamp), max(maxTimestamp) "
                                            f"FROM table_partitions({literal(name)})")
            if summary is None:
                return AdministrationTable(columns, [], "This QuestDB version or login cannot read table_partitions().", False)
            rows.append([name, partitioning, *summary[0]])
        scope = "Partitioned tables with their partition count, rows and size on disk."
        if len(partitioned) > PARTITIONED_TABLE_LIMIT:
            scope += f" Showing the first {PARTITIONED_TABLE_LIMIT} of {len(partitioned)} tables by name."
        return bounded(columns, rows, scope, PARTITIONED_TABLE_LIMIT)

    def dashboard(self, connection: Any) -> list[Metric]:
        rows = self._wal(connection)
        scope = "WAL tables"
        if rows is None:
            return [Metric(label, None, unit, WAL_HINT, key, "gauge", scope, "Ingestion")
                    for key, label, unit in (("pending", "Pending transactions", "transactions"), ("largest", "Largest table backlog", "transactions"),
                                             ("suspended", "Suspended tables", "tables"), ("tables", "WAL tables", "tables"))]
        truncated = f" (first {WAL_LIMIT} tables)" if len(rows) > WAL_LIMIT else ""
        rows = rows[:WAL_LIMIT]
        gaps = [row[4] for row in rows if row[4] is not None]
        return [Metric("Pending transactions", sum(gaps), "transactions", "", "pending", "gauge", scope + truncated, "Ingestion"),
                Metric("Largest table backlog", max(gaps, default=0), "transactions", "", "largest", "gauge", scope + truncated, "Ingestion"),
                Metric("Suspended tables", sum(1 for row in rows if row[1]), "tables", "", "suspended", "gauge", scope + truncated, "Ingestion"),
                Metric("WAL tables", len(rows), "tables", "", "tables", "gauge", scope + truncated, "Ingestion")]


class QuestDbConnector(PgWireConnector):
    administration = QuestDbAdministration()
    connection_parameters = (CONNECT_TIMEOUT,)

    id = "questdb"
    name = "QuestDB"
    default_port = 8812
    watermark = "questdb"
    aliases = ("quest",)
    prepare_threshold = None

    def connect(self, host: str, port: int, username: str, password: str, database: str, *, tls: VerifiedTLS | None = None,
                **driver_options: Any) -> Any:
        connection = super().connect(host, port, username, password, database or "qdb", tls=tls, **driver_options)
        from psycopg.abc import Buffer
        from psycopg.types.datetime import TimestampBinaryLoader, TimestampLoader

        # QuestDB timestamps are UTC, even though PGWire reports timestamp without time zone.
        class UtcTimestampLoader(TimestampLoader):
            def load(self, data: Buffer) -> datetime:
                return super().load(data).replace(tzinfo=timezone.utc)

        class UtcTimestampBinaryLoader(TimestampBinaryLoader):
            def load(self, data: Buffer) -> datetime:
                return super().load(data).replace(tzinfo=timezone.utc)

        connection.adapters.register_loader("timestamp", UtcTimestampLoader)
        connection.adapters.register_loader("timestamp", UtcTimestampBinaryLoader)
        return connection

    def visualization_capabilities(self) -> dict[str, Any]:
        return {"timeSeries": True, "supportedLiveModes": ["polling"], "serverSideAggregation": True, "timeBucketing": True,
                "incrementalQueries": True, "latestValueQueries": False, "queryCancellation": True}

    def time_series_query(self, spec: TimeSeriesQuerySpec) -> str:
        source = strip_statement(spec.sql)
        if not is_read_only_statement(source):
            raise ValueError("Only read-only SELECT queries can be visualised as time series.")
        if spec.aggregation not in AGGREGATIONS:
            raise ValueError("Unsupported time-series aggregation.")
        if spec.interval_seconds is not None and (spec.interval_seconds < 1 or not spec.value_columns):
            raise ValueError("Time bucketing needs a positive interval and at least one value column.")
        if spec.limit is not None and spec.limit < 1:
            raise ValueError("The time-series row limit must be positive.")
        time = '"q".' + quote(spec.time_column)
        where = []
        if spec.since:
            where.append(f"{time} {'>' if spec.since_exclusive else '>='} {literal(spec.since)}")
        if spec.until:
            where.append(f"{time} <= {literal(spec.until)}")
        where_sql = (" WHERE " + " AND ".join(where)) if where else ""
        if spec.interval_seconds is not None:
            select = [f"timestamp_floor('{int(spec.interval_seconds)}s', {time}) AS {quote(spec.time_column)}"]
            group = [quote(spec.time_column)]
            if spec.group_column:
                select.append('"q".' + quote(spec.group_column) + " AS " + quote(spec.group_column))
                group.append(quote(spec.group_column))
            select.extend(f'{spec.aggregation}("q".{quote(column)}) AS {quote(column)}' for column in spec.value_columns)
            sql = f'SELECT {", ".join(select)} FROM ({source}) AS "q"{where_sql} GROUP BY {", ".join(group)} ORDER BY {", ".join(group)}'
        else:
            sql = f'SELECT "q".* FROM ({source}) AS "q"{where_sql} ORDER BY {time}'
        return sql + (f" LIMIT {int(spec.limit)}" if spec.limit is not None else "")


plugin = QuestDbConnector()
