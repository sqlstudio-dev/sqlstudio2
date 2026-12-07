"""MariaDB connector using its compatible wire protocol."""

from typing import Any

from app.plugins.administration import AdministrationPage, AdministrationTable, Metric
from app.plugins.sql_administration import numeric, series, text
from plugins.mysql_connector import ACCESS_DENIED, MySqlAdministration, MySqlConnector, pymysql

SERVER = "Server"
#: Pages whose MySQL implementation is verified on MariaDB; they are reused as they are.
SHARED_PAGES = ("client-connections", "users-privileges", "status-variables")


def _global(connection: Any, kind: str, names: tuple[str, ...]) -> dict[str, Any] | None:
    """Named global status counters or variables, or ``None`` when the account may not read them."""
    placeholders = ",".join(["%s"] * len(names))
    try:
        # A buffered cursor: the session's streaming default would leave unread rows on the shared connection.
        with connection.cursor(pymysql.cursors.Cursor) as cursor:
            cursor.execute(f"SHOW GLOBAL {kind} WHERE Variable_name IN ({placeholders})", names)
            return {str(text(name)).lower(): text(value) for name, value in cursor.fetchall()}
    except pymysql.Error as error:
        if not error.args or error.args[0] not in ACCESS_DENIED:
            raise
        return None


class MariaDbAdministration:
    pages = (
        AdministrationPage("server-status", "Server Status", "Management", "metrics"),
        AdministrationPage("client-connections", "Sessions", "Management", "table"),
        AdministrationPage("users-privileges", "Grants", "Management", "table"),
        AdministrationPage("status-variables", "Status and System Variables", "Management", "variables"),
        AdministrationPage("dashboard", "Dashboard", "Performance", "live"),
    )

    def __init__(self) -> None:
        self._shared = MySqlAdministration()

    def read(self, connection: Any, page_id: str) -> list[Metric] | AdministrationTable:
        if page_id in SHARED_PAGES:
            return self._shared.read(connection, page_id)
        if page_id == "server-status":
            return self._server_status(connection)
        if page_id == "dashboard":
            return self._dashboard(connection)
        raise ValueError("Unknown administration page.")

    def _server_status(self, connection: Any) -> list[Metric]:
        variables = _global(connection, "VARIABLES", ("version", "version_comment", "hostname", "port", "version_compile_os",
                                                      "version_compile_machine", "datadir", "max_connections", "log_bin",
                                                      "performance_schema", "wsrep_on", "default_storage_engine"))
        status = _global(connection, "STATUS", ("uptime", "threads_connected", "max_used_connections", "wsrep_cluster_size",
                                                "wsrep_cluster_status", "wsrep_local_state_comment"))
        denied = "Access denied for this account"

        def value(source: dict[str, Any] | None, key: str, label: str, unit: str = "") -> Metric:
            if source is None:
                return Metric(label, None, unit, denied)
            raw = source.get(key)
            return Metric(label, numeric(raw) if unit else raw, unit, "" if raw is not None else "Not reported by this server")

        metrics = [value(variables, "version", "Server version"), value(variables, "version_comment", "Edition"),
                   value(variables, "hostname", "Hostname"), value(variables, "port", "Port"),
                   value(variables, "version_compile_os", "Compiled for"), value(variables, "version_compile_machine", "Architecture"),
                   value(variables, "datadir", "Data directory"), value(status, "uptime", "Uptime", "seconds"),
                   value(status, "threads_connected", "Connected threads", "threads"),
                   value(status, "max_used_connections", "Most connections used", "connections"),
                   value(variables, "max_connections", "Connection limit", "connections"),
                   value(variables, "default_storage_engine", "Default storage engine"), value(variables, "log_bin", "Binary logging"),
                   value(variables, "performance_schema", "Performance Schema")]
        if variables is not None and str(variables.get("wsrep_on", "OFF")).upper() == "ON":
            metrics += [value(status, "wsrep_cluster_status", "Galera cluster status"),
                        value(status, "wsrep_cluster_size", "Galera cluster nodes", "nodes"),
                        value(status, "wsrep_local_state_comment", "Galera node state")]
        return metrics

    def _dashboard(self, connection: Any) -> list[Metric]:
        names = ("threads_connected", "threads_running", "bytes_received", "bytes_sent", "questions", "com_select", "com_insert",
                 "com_update", "com_delete", "innodb_buffer_pool_pages_total", "innodb_buffer_pool_pages_free",
                 "innodb_buffer_pool_read_requests", "innodb_buffer_pool_reads", "wsrep_local_recv_queue")
        status = _global(connection, "STATUS", names)
        denied = "Access denied for this account"
        metrics = [
            series(status, "threads_connected", "Connections", "threads", "gauge", SERVER, "Connections", denied),
            series(status, "threads_running", "Running threads", "threads", "gauge", SERVER, "Connections", denied),
            series(status, "bytes_received", "Bytes received", "bytes", "counter", SERVER, "Network", denied),
            series(status, "bytes_sent", "Bytes sent", "bytes", "counter", SERVER, "Network", denied),
            series(status, "questions", "Statements", "statements", "counter", SERVER, "Statements", denied),
            series(status, "com_select", "SELECT", "statements", "counter", SERVER, "Statements", denied),
            series(status, "com_insert", "INSERT", "statements", "counter", SERVER, "Statements", denied),
            series(status, "com_update", "UPDATE", "statements", "counter", SERVER, "Statements", denied),
            series(status, "com_delete", "DELETE", "statements", "counter", SERVER, "Statements", denied),
        ]
        total = numeric((status or {}).get("innodb_buffer_pool_pages_total"))
        free = numeric((status or {}).get("innodb_buffer_pool_pages_free"))
        usage = round(100 * (total - free) / total, 2) if total and free is not None else None
        metrics += [
            Metric("InnoDB buffer pool in use", usage, "%", denied if status is None else "" if usage is not None else "Not reported by this server",
                   "innodb_buffer_usage", "gauge", SERVER, "InnoDB"),
            series(status, "innodb_buffer_pool_read_requests", "Buffer pool read requests", "requests", "counter", SERVER, "InnoDB", denied),
            series(status, "innodb_buffer_pool_reads", "Reads from disk", "reads", "counter", SERVER, "InnoDB", denied),
        ]
        if status is not None and status.get("wsrep_local_recv_queue") is not None:
            metrics.append(series(status, "wsrep_local_recv_queue", "Galera receive queue", "write sets", "gauge", "This node", "Galera", denied))
        return metrics


class MariaDBConnector(MySqlConnector):
    administration = MariaDbAdministration()
    id = "mariadb"
    name = "MariaDB"
    watermark = "mariadb"

    def modeling_versions(self) -> tuple[dict[str, str], ...]:
        return tuple(v for v in super().modeling_versions() if v["id"].startswith("mariadb-"))


plugin = MariaDBConnector()
