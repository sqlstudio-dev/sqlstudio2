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


"""PostgreSQL connector plugin backed by psycopg 3."""

from typing import Any

from app.plugins.administration import AdministrationPage, AdministrationTable, Metric
from app.plugins.base import TimeSeriesQuerySpec, is_read_only_statement, strip_statement
from app.plugins.pgwire import PgWireConnector, literal, quote, unreadable_source
from app.plugins.sql_administration import SqlCatalog, numeric, series, text

CLUSTER = "All databases in the cluster"
SESSIONS = "Client sessions in the cluster"
#: Settings that only superusers and pg_read_all_settings members may read; pg_settings omits them for everyone else.
PROTECTED_SETTINGS = (("data_directory", "Data directory"), ("config_file", "Configuration file"), ("hba_file", "Client authentication file"))


class PostgreSqlAdministration:
    pages = (
        AdministrationPage("server-status", "Server Status", "Management", "metrics"),
        AdministrationPage("sessions", "Sessions", "Management", "table"),
        AdministrationPage("roles", "Roles", "Management", "table"),
        AdministrationPage("settings", "Settings", "Management", "table"),
        AdministrationPage("dashboard", "Dashboard", "Performance", "live"),
    )

    def __init__(self) -> None:
        self.catalog = SqlCatalog(unreadable_source)

    def read(self, connection: Any, page_id: str) -> list[Metric] | AdministrationTable:
        reader = {"server-status": self.server_status, "sessions": self.sessions, "roles": self.roles,
                  "settings": self.settings, "dashboard": self.dashboard}.get(page_id)
        if reader is None:
            raise ValueError("Unknown administration page.")
        return reader(connection)

    def server_status(self, connection: Any) -> list[Metric]:
        (version, database, user, address, port, started, uptime, limit, size, sessions, encoding, zone,
         recovery) = self.catalog.rows(connection, (
            "SELECT current_setting('server_version'), current_database(), current_user, host(inet_server_addr()), inet_server_port(), "
            "pg_postmaster_start_time(), EXTRACT(EPOCH FROM now() - pg_postmaster_start_time())::bigint, "
            "current_setting('max_connections')::int, pg_database_size(current_database()), "
            "(SELECT count(*) FROM pg_stat_activity WHERE backend_type = 'client backend'), "
            "current_setting('server_encoding'), current_setting('TimeZone'), pg_is_in_recovery()"))[0]
        protected = dict(self.catalog.rows(connection, "SELECT name, setting FROM pg_settings WHERE name = ANY(%s)",
                                           ([name for name, _ in PROTECTED_SETTINGS],)))
        metrics = [
            Metric("Server version", text(version)), Metric("Database", text(database), scope="Connected database"),
            Metric("Login role", text(user)), Metric("Server address", text(address) or "Local socket"),
            Metric("Port", numeric(port)), Metric("Running since", text(started)), Metric("Uptime", numeric(uptime), "seconds"),
            Metric("Role", "Standby (recovery)" if recovery else "Primary"),
            Metric("Connection limit", numeric(limit), "connections"),
            Metric("Client sessions", numeric(sessions), "sessions", scope=SESSIONS),
            Metric("Database size", numeric(size), "bytes", scope="Connected database"),
            Metric("Server encoding", text(encoding)), Metric("Time zone", text(zone)),
        ]
        metrics += [Metric(label, text(protected[name])) if name in protected
                    else Metric(label, None, restriction="Requires superuser or pg_read_all_settings") for name, label in PROTECTED_SETTINGS]
        return metrics

    def sessions(self, connection: Any) -> AdministrationTable:
        return self.catalog.table(
            connection, "pg_stat_activity",
            ("PID", "User", "Database", "Application", "Client", "State", "Wait type", "Wait event", "Connected", "Query age (seconds)", "Query"),
            "SELECT pid, usename, datname, application_name, host(client_addr), state, wait_event_type, wait_event, "
            "date_trunc('second', backend_start), EXTRACT(EPOCH FROM now() - query_start)::bigint, left(query, 1024) "
            "FROM pg_stat_activity WHERE backend_type = 'client backend' ORDER BY pid LIMIT 201",
            "Client sessions in the cluster. Query text and client details of other roles are shown only with pg_read_all_stats.",
            "This login cannot read pg_stat_activity.")

    def roles(self, connection: Any) -> AdministrationTable:
        return self.catalog.table(
            connection, "pg_roles",
            ("Role", "Held as", "Superuser", "Create roles", "Create databases", "Can log in", "Replication", "Bypass RLS"),
            "SELECT r.rolname, CASE WHEN r.rolname = current_user THEN 'Current login' ELSE 'Membership' END, r.rolsuper, "
            "r.rolcreaterole, r.rolcreatedb, r.rolcanlogin, r.rolreplication, r.rolbypassrls FROM pg_roles r "
            "WHERE pg_has_role(current_user, r.oid, 'MEMBER') ORDER BY r.rolname <> current_user, r.rolname LIMIT 501",
            "The current login and the roles it is a member of, directly or indirectly.", "This login cannot read pg_roles.", 500)

    def settings(self, connection: Any) -> AdministrationTable:
        return self.catalog.table(
            connection, "pg_settings", ("Name", "Value", "Unit", "Category", "Source", "Applies", "Pending restart"),
            "SELECT name, setting, unit, category, source, context, pending_restart FROM pg_settings ORDER BY name LIMIT 1001",
            "Effective settings visible to this login. Some file locations require pg_read_all_settings.",
            "This login cannot read pg_settings.", 1000)

    def dashboard(self, connection: Any) -> list[Metric]:
        denied = "This login cannot read the statistics views"
        totals = self.catalog.optional(connection, "pg_stat_database",
                                       "SELECT sum(xact_commit), sum(xact_rollback), sum(deadlocks), sum(blks_hit), sum(blks_read), "
                                       "sum(temp_bytes) FROM pg_stat_database")
        activity = self.catalog.optional(connection, "pg_stat_activity",
                                         "SELECT count(*) FILTER (WHERE state = 'active'), count(*), "
                                         "count(*) FILTER (WHERE wait_event_type = 'Lock') FROM pg_stat_activity "
                                         "WHERE backend_type = 'client backend'")
        database = dict(zip(("xact_commit", "xact_rollback", "deadlocks", "blks_hit", "blks_read", "temp_bytes"), totals[0])) if totals else None
        sessions = dict(zip(("active", "total", "waiting"), activity[0])) if activity else None
        return [
            series(database, "xact_commit", "Commits", "transactions", "counter", CLUSTER, "Transactions", denied),
            series(database, "xact_rollback", "Rollbacks", "transactions", "counter", CLUSTER, "Transactions", denied),
            series(database, "deadlocks", "Deadlocks", "deadlocks", "counter", CLUSTER, "Transactions", denied),
            series(sessions, "active", "Active sessions", "sessions", "gauge", SESSIONS, "Sessions", denied),
            series(sessions, "total", "Client sessions", "sessions", "gauge", SESSIONS, "Sessions", denied),
            series(sessions, "waiting", "Waiting on locks", "sessions", "gauge", SESSIONS, "Sessions", denied),
            Metric("Buffer cache hit ratio", None, "%", "" if database else denied, "cache_hit", "ratio", CLUSTER, "I/O",
                   ("blks_hit", "blks_read")),
            series(database, "blks_read", "Blocks read from disk", "blocks", "counter", CLUSTER, "I/O", denied),
            series(database, "blks_hit", "Blocks found in cache", "blocks", "counter", CLUSTER, "I/O", denied),
            series(database, "temp_bytes", "Temporary file bytes", "bytes", "counter", CLUSTER, "I/O", denied),
        ]


class PostgreSqlConnector(PgWireConnector):
    administration = PostgreSqlAdministration()
    id = "postgresql"
    name = "PostgreSQL"
    default_port = 5432
    watermark = "postgresql"
    aliases = ("postgres",)

    def visualization_capabilities(self) -> dict[str, Any]:
        # LISTEN/NOTIFY is not a query stream, so PostgreSQL also offers polling only.
        return {"timeSeries": True, "supportedLiveModes": ["polling"], "serverSideAggregation": True, "timeBucketing": True,
                "incrementalQueries": True, "latestValueQueries": False, "queryCancellation": True}

    def time_series_query(self, spec: TimeSeriesQuerySpec) -> str:
        source = strip_statement(spec.sql)
        if not is_read_only_statement(source):
            raise ValueError("Only read-only SELECT queries can be visualised as time series.")
        time = '"q".' + quote(spec.time_column)
        where = []
        if spec.since:
            where.append(f"{time} {'>' if spec.since_exclusive else '>='} {literal(spec.since)}")
        if spec.until:
            where.append(f"{time} <= {literal(spec.until)}")
        where_sql = (" WHERE " + " AND ".join(where)) if where else ""
        if spec.interval_seconds:
            seconds = int(spec.interval_seconds)
            # date_bin keeps the column's own type (timestamp vs timestamptz); the untyped origin literal adapts to it.
            select = [f"date_bin(make_interval(secs => {seconds}), {time}, '2000-01-01') AS {quote(spec.time_column)}"]
            group = ["1"]
            if spec.group_column:
                select.append('"q".' + quote(spec.group_column) + " AS " + quote(spec.group_column))
                group.append("2")
            fn = spec.aggregation.lower()
            select.extend(f"{fn}(\"q\".{quote(column)}) AS {quote(column)}" for column in spec.value_columns)
            sql = f"SELECT {', '.join(select)} FROM ({source}) AS \"q\"{where_sql} GROUP BY {', '.join(group)} ORDER BY {', '.join(group)}"
        else:
            sql = f"SELECT \"q\".* FROM ({source}) AS \"q\"{where_sql} ORDER BY {time}"
        return sql + (f" LIMIT {int(spec.limit)}" if spec.limit else "")


plugin = PostgreSqlConnector()
