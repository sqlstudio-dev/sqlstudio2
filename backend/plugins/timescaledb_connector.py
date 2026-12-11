"""TimescaleDB connector using the PostgreSQL wire protocol."""

from typing import Any

from app.plugins.administration import AdministrationPage, AdministrationTable, Metric
from app.plugins.sql_administration import series
from plugins.postgresql_connector import PostgreSqlAdministration, PostgreSqlConnector

DATABASE = "Connected database"
EXTENSION_HINT = "The timescaledb extension is not installed in this database, or this login cannot read timescaledb_information."
TIMESCALE_TABLES: dict[str, tuple[tuple[str, ...], str, str]] = {
    "hypertables": (
        ("Schema", "Hypertable", "Dimensions", "Chunks", "Compression", "Total size (bytes)"),
        "SELECT h.hypertable_schema, h.hypertable_name, h.num_dimensions, h.num_chunks, h.compression_enabled, "
        "hypertable_size(format('%I.%I', h.hypertable_schema, h.hypertable_name)::regclass) "
        "FROM timescaledb_information.hypertables h ORDER BY 1, 2 LIMIT 201",
        "Hypertables in the connected database with their chunk count and total size, including indexes and TOAST.",
    ),
    "chunks": (
        ("Schema", "Hypertable", "Chunk", "Range start", "Range end", "Compressed", "Size (bytes)"),
        "SELECT c.hypertable_schema, c.hypertable_name, c.chunk_name, coalesce(c.range_start::text, c.range_start_integer::text), "
        "coalesce(c.range_end::text, c.range_end_integer::text), c.is_compressed, "
        "pg_total_relation_size(format('%I.%I', c.chunk_schema, c.chunk_name)::regclass) "
        "FROM timescaledb_information.chunks c ORDER BY c.hypertable_schema, c.hypertable_name, c.range_end DESC NULLS LAST LIMIT 201",
        "Chunks by time range, newest first, showing how storage is distributed over time.",
    ),
    "continuous-aggregates": (
        ("Schema", "View", "Source hypertable", "Materialized only", "Compression"),
        "SELECT view_schema, view_name, hypertable_schema || '.' || hypertable_name, materialized_only, compression_enabled "
        "FROM timescaledb_information.continuous_aggregates ORDER BY 1, 2 LIMIT 201",
        "Continuous aggregates in the connected database. Policy Jobs shows whether their refresh policies keep up.",
    ),
    "policy-jobs": (
        ("Job", "Policy", "Procedure", "Hypertable", "Schedule", "Enabled", "Last result", "Last success",
         "Seconds since success", "Last duration", "Runs", "Failures", "Next start"),
        "SELECT j.job_id, j.application_name, j.proc_schema || '.' || j.proc_name, j.hypertable_schema || '.' || j.hypertable_name, "
        "j.schedule_interval, j.scheduled, s.last_run_status, s.last_successful_finish, "
        "EXTRACT(EPOCH FROM now() - s.last_successful_finish)::bigint, s.last_run_duration, s.total_runs, s.total_failures, s.next_start "
        "FROM timescaledb_information.jobs j LEFT JOIN timescaledb_information.job_stats s ON s.job_id = j.job_id "
        "ORDER BY j.job_id LIMIT 201",
        "Background jobs such as retention, compression and continuous aggregate refresh, with their latest run.",
    ),
}


class TimescaleAdministration(PostgreSqlAdministration):
    pages = PostgreSqlAdministration.pages[:-1] + (
        AdministrationPage("hypertables", "Hypertables & Chunks", "TimescaleDB", "table",
                           (("hypertables", "Hypertables"), ("chunks", "Chunks by time range"))),
        AdministrationPage("continuous-aggregates", "Continuous Aggregates", "TimescaleDB", "table"),
        AdministrationPage("policy-jobs", "Policy Jobs", "TimescaleDB", "table"),
        PostgreSqlAdministration.pages[-1],
    )

    def read(self, connection: Any, page_id: str) -> list[Metric] | AdministrationTable:
        if page_id in TIMESCALE_TABLES:
            columns, sql, scope = TIMESCALE_TABLES[page_id]
            return self.catalog.table(connection, "timescaledb:" + page_id, columns, sql, scope, EXTENSION_HINT)
        return super().read(connection, page_id)

    def dashboard(self, connection: Any) -> list[Metric]:
        chunks = self.catalog.optional(connection, "timescaledb:chunks",
                                       "SELECT count(*), count(*) FILTER (WHERE is_compressed) FROM timescaledb_information.chunks")
        jobs = self.catalog.optional(connection, "timescaledb:policy-jobs",
                                     "SELECT count(*) FILTER (WHERE s.last_run_status = 'Failed'), "
                                     "max(EXTRACT(EPOCH FROM now() - s.last_successful_finish))::bigint "
                                     "FROM timescaledb_information.jobs j JOIN timescaledb_information.job_stats s ON s.job_id = j.job_id "
                                     "WHERE j.scheduled")
        storage = dict(zip(("chunks", "compressed"), chunks[0])) if chunks else None
        health = dict(zip(("failed", "stale"), jobs[0])) if jobs else None
        return super().dashboard(connection) + [
            series(storage, "chunks", "Chunks", "chunks", "gauge", DATABASE, "TimescaleDB", EXTENSION_HINT),
            series(storage, "compressed", "Compressed chunks", "chunks", "gauge", DATABASE, "TimescaleDB", EXTENSION_HINT),
            series(health, "failed", "Jobs whose last run failed", "jobs", "gauge", DATABASE, "TimescaleDB", EXTENSION_HINT),
            series(health, "stale", "Longest time since a job succeeded", "seconds", "gauge", DATABASE, "TimescaleDB", EXTENSION_HINT),
        ]


class TimescaleDBConnector(PostgreSqlConnector):
    administration = TimescaleAdministration()
    id = "timescaledb"
    name = "TimescaleDB"
    watermark = "timescaledb"
    aliases = ("timescale",)


plugin = TimescaleDBConnector()
