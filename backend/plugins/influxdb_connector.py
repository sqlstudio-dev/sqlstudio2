"""InfluxDB 3 SQL connection plugin."""

import ssl
from contextlib import closing
from datetime import timedelta
from ipaddress import ip_address
from statistics import quantiles
from typing import Any
from urllib.parse import urlsplit

from app.plugins.administration import AdministrationPage, AdministrationTable, Metric, bounded
from app.plugins.base import MetadataPage, MetadataRequest
from app.plugins.dbapi import DbApiConnector
from app.plugins.parameters import Parameter
from app.plugins.sql_administration import SqlCatalog, text
from app.plugins.tls import VerifiedTLS

HISTORY_LIMIT = 1000
QUERY_COLUMNS = (("issue_time", "Issued"), ("query_type", "Type"), ("success", "Succeeded"), ("running", "Running"),
                 ("end2end_duration", "Duration (ms)"), ("compute_duration", "Compute (ms)"), ("query_text", "Query"))
HISTORY = "Queries retained in system.queries"
HISTORY_HINT = "This deployment or token cannot read system.queries."


def _milliseconds(value: Any) -> float | None:
    """A query duration in milliseconds from an Arrow duration, interval or nanosecond count."""
    if value is None:
        return None
    if isinstance(value, timedelta):
        return value.total_seconds() * 1000
    nanoseconds = getattr(value, "nanoseconds", None)
    if nanoseconds is not None:  # Arrow MonthDayNano interval; query durations never span days.
        return (getattr(value, "days", 0) * 86_400_000_000_000 + nanoseconds) / 1_000_000
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        return value / 1_000_000
    return None


def _display(key: str, value: Any) -> Any:
    if key.endswith("_duration"):
        milliseconds = _milliseconds(value)
        return None if milliseconds is None else round(milliseconds, 2)
    return value


class InfluxDbAdministration:
    pages = (
        AdministrationPage("database-tables", "Database & Tables", "Management", "table"),
        AdministrationPage("recent-queries", "Recent Queries", "Performance", "table"),
        AdministrationPage("dashboard", "Dashboard", "Performance", "live"),
    )

    def __init__(self, not_readable: Any) -> None:
        self.catalog = SqlCatalog(not_readable)

    def read(self, connection: Any, page_id: str) -> list[Metric] | AdministrationTable:
        if page_id == "database-tables":
            return self.catalog.table(connection, "information_schema.tables", ("Schema", "Table", "Type"),
                                      "SELECT table_schema, table_name, table_type FROM information_schema.tables "
                                      "ORDER BY table_schema, table_name LIMIT 1001",
                                      "Tables in the connected database, including system tables readable with this token.",
                                      "This token cannot list tables.", 1000)
        if page_id == "recent-queries":
            return self.recent_queries(connection)
        if page_id == "dashboard":
            return self.dashboard(connection)
        raise ValueError("Unknown administration page.")

    def _history(self, connection: Any, limit: int) -> list[dict[str, Any]] | None:
        return self.catalog.optional_records(connection, "system.queries",
                                             f"SELECT * FROM system.queries ORDER BY issue_time DESC LIMIT {int(limit)}")

    def recent_queries(self, connection: Any) -> AdministrationTable:
        records = self._history(connection, 201)
        if records is None:
            return AdministrationTable(tuple(label for _, label in QUERY_COLUMNS), [], HISTORY_HINT, False)
        # Editions differ in the columns they record; show the known ones this server has.
        present = [(key, label) for key, label in QUERY_COLUMNS if not records or key in records[0]]
        rows = [[_display(key, record.get(key)) for key, _ in present] for record in records]
        return bounded(tuple(label for _, label in present), rows,
                       "Most recent queries retained by this server. Retention depends on the deployment.", 200)

    def dashboard(self, connection: Any) -> list[Metric]:
        records = self._history(connection, HISTORY_LIMIT)
        keys = (("retained", "Retained queries", "queries"), ("failed", "Failed queries", "queries"), ("running", "Running queries", "queries"),
                ("p50", "Median duration", "ms"), ("p95", "95th percentile duration", "ms"))
        if records is None:
            return [Metric(label, None, unit, HISTORY_HINT, key, "gauge", HISTORY, "Queries") for key, label, unit in keys] +                 [Metric("History since", None, restriction=HISTORY_HINT, id="since", scope=HISTORY, group="Queries")]
        durations = sorted(d for d in (_milliseconds(r.get("end2end_duration")) for r in records if r.get("running") is not True) if d is not None)
        cuts = quantiles(durations, n=20, method="inclusive") if len(durations) > 1 else durations * 19
        values = {"retained": len(records), "failed": sum(1 for r in records if r.get("success") is False),
                  "running": sum(1 for r in records if r.get("running") is True),
                  "p50": round(cuts[9], 2) if cuts else None, "p95": round(cuts[18], 2) if cuts else None}
        scope = HISTORY + (f" (latest {HISTORY_LIMIT})" if len(records) >= HISTORY_LIMIT else "")
        oldest = min((r["issue_time"] for r in records if r.get("issue_time") is not None), default=None)
        return [Metric(label, values[key], unit, "" if values[key] is not None else "No completed queries retained",
                       key, "gauge", scope, "Queries") for key, label, unit in keys] +             [Metric("History since", text(oldest), restriction="" if oldest else "No queries retained", id="since", scope=scope, group="Queries")]


class InfluxDBConnector(DbApiConnector):
    sql_dialect = "influxsql"
    connection_parameters = (Parameter("query_timeout", "Query timeout (seconds)", 1, 3600),
                             Parameter("fetch_timeout", "Fetch timeout (seconds)", 1, 3600),)

    tls_mode = "configurable"
    id = "influxdb"
    name = "InfluxDB 3"
    module_name = "adbc_driver_flightsql.dbapi"
    driver = "adbc-driver-flightsql and pyarrow"
    default_port = 8181
    watermark = "influxdb"

    def __init__(self) -> None:
        self.administration = InfluxDbAdministration(self._not_readable)

    def _not_readable(self, error: BaseException) -> bool:
        status = getattr(getattr(error, "status_code", None), "name", None)
        return status in {"NOT_FOUND", "UNAUTHORIZED"} or (
            status == "INVALID_ARGUMENT" and "not found" in str(error).lower()
        )

    def metadata_failure(self, error: BaseException) -> str:
        status = getattr(getattr(error, "status_code", None), "name", None)
        if status in {"UNAUTHENTICATED", "UNAUTHORIZED"}:
            return "unauthorized"
        if status in {"IO", "TIMEOUT"}:
            return "disconnected"
        return "failed"

    def schema_browser(self) -> bool:
        return True

    def metadata(self, connection: Any, request: MetadataRequest) -> MetadataPage:
        items: list[dict[str, Any]] = []
        if request.kind == "columns":
            fields = connection.adbc_get_table_schema(request.table, db_schema_filter=request.schema)
            items = [{"name": field.name, "type": str(field.type), "nullable": "YES" if field.nullable else "NO",
                      "columnKey": "", "extra": "", "comment": "", "defaultValue": None} for field in fields]
        elif request.kind in {"schemas", "tables", "views"}:
            schemas_only = request.kind == "schemas"
            with connection.adbc_get_objects(depth="db_schemas" if schemas_only else "tables",
                                             db_schema_filter=request.schema) as reader:
                for batch in reader:
                    for catalog in batch.to_pylist():
                        for schema in catalog["catalog_db_schemas"] or ():
                            if schemas_only:
                                items.append({"name": schema["db_schema_name"]})
                            elif schema["db_schema_name"] == request.schema:
                                items.extend({"name": table["table_name"]} for table in schema["db_schema_tables"] or ()
                                             if (table["table_type"] == "VIEW") == (request.kind == "views"))
            items.sort(key=lambda item: item["name"])
        needle = (request.filter or "").casefold()
        matches = [item for item in items if needle in item["name"].casefold()]
        end = request.offset + request.limit
        return MetadataPage(matches[request.offset:end], len(matches) > end)

    def connect(self, host: str, port: int, username: str, password: str, database: str, *, tls: VerifiedTLS | None = None,
                **driver_options: Any) -> Any:
        # TLS by default. Local Core installations can explicitly select http://.
        endpoint = urlsplit(host if "://" in host else f"https://{host}")
        if (endpoint.scheme not in ("http", "https") or not endpoint.hostname or endpoint.username is not None
                or endpoint.port is not None or endpoint.path or endpoint.query or endpoint.fragment):
            raise ValueError("Enter a hostname with an optional http:// or https:// prefix and a separate port.")
        if tls is not None and endpoint.scheme != "https":
            raise ValueError("Verified TLS requires an HTTPS endpoint.")
        hostname = endpoint.hostname
        if ":" in hostname:
            hostname = f"[{ip_address(hostname)}]"
        scheme = "grpc+tls" if endpoint.scheme == "https" else "grpc"
        options = {"adbc.flight.sql.rpc.call_header.database": database, "adbc.flight.sql.rpc.timeout_seconds.query": "60"}
        for phase in ("query", "fetch"):
            key = f"{phase}_timeout"
            if key in driver_options:
                options[f"adbc.flight.sql.rpc.timeout_seconds.{phase}"] = str(driver_options[key])
        if tls and tls.caFile:
            roots = tls.context().get_ca_certs(binary_form=True)
            if not roots:
                raise ValueError("The selected file contains no trusted CA certificates.")
            options["adbc.flight.sql.client_option.tls_root_certs"] = "".join(ssl.DER_cert_to_PEM_cert(cert) for cert in roots)
        if password:
            options["adbc.flight.sql.authorization_header"] = f"Bearer {password}"
        connection = self.api.connect(f"{scheme}://{hostname}:{port}", db_kwargs=options, autocommit=True)
        try:
            # Flight SQL defers database selection and authentication until the first query.
            with closing(connection.cursor()) as cursor:
                cursor.execute("SELECT 1")
                cursor.fetchone()
        except Exception:
            connection.close()
            raise
        return connection


plugin = InfluxDBConnector()
