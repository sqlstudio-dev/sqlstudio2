"""Oracle Database SQL connection plugin."""

from typing import Any

from app.plugins.administration import AdministrationPage, AdministrationTable, Metric
from app.plugins.base import MetadataPage, MetadataRequest
from app.plugins.dbapi import DbApiConnector
from app.plugins.parameters import Parameter
from app.plugins.sql_administration import SqlCatalog, numeric, series, text
from app.plugins.tls import VerifiedTLS
from plugins import oracle_metadata

#: ORA-00942 (no such table or view, also returned for views the login may not see) and ORA-01031 (insufficient privileges).
NOT_READABLE = {942, 1031}
#: Invalid or locked credentials, and privilege errors.
ACCESS_DENIED = {1017, 1031, 28000}
#: ORA-03113/03114/03135 and the thin driver's closed-connection errors.
CONNECTION_LOST = {3113, 3114, 3135}
INSTANCE = "Instance (cumulative since startup)"
CATALOG_HINT = "Requires SELECT on {view} (for example through SELECT_CATALOG_ROLE)."
SYSSTAT = (("execute count", "executions", "Executions", "executions"), ("user commits", "commits", "Commits", "transactions"),
           ("user rollbacks", "rollbacks", "Rollbacks", "transactions"), ("redo size", "redo", "Redo generated", "bytes"),
           ("session logical reads", "logical_reads", "Logical reads", "blocks"), ("physical reads", "physical_reads", "Physical reads", "blocks"))
WAIT_CLASSES = ("User I/O", "System I/O", "Concurrency", "Commit", "Application", "Configuration", "Network", "Cluster", "Other")


def _code(error: BaseException) -> int | None:
    detail = error.args[0] if error.args else None
    return getattr(detail, "code", None)


def _not_readable(error: BaseException) -> bool:
    return _code(error) in NOT_READABLE


class OracleAdministration:
    pages = (
        AdministrationPage("instance-status", "Instance Status", "Management", "metrics"),
        AdministrationPage("sessions", "Sessions", "Management", "table"),
        AdministrationPage("grants", "Current Grants", "Management", "table"),
        AdministrationPage("parameters", "Parameters", "Management", "table"),
        AdministrationPage("dashboard", "Dashboard", "Performance", "live"),
    )

    def __init__(self) -> None:
        self.catalog = SqlCatalog(_not_readable)

    def read(self, connection: Any, page_id: str) -> list[Metric] | AdministrationTable:
        reader = {"instance-status": self.instance_status, "sessions": self.sessions, "grants": self.grants,
                  "parameters": self.parameters, "dashboard": self.dashboard}.get(page_id)
        if reader is None:
            raise ValueError("Unknown administration page.")
        return reader(connection)

    def instance_status(self, connection: Any) -> list[Metric]:
        # USERENV is readable by every session; the V$ views need catalog privileges.
        instance, host, database, container, user, service = self.catalog.rows(connection, (
            "SELECT sys_context('USERENV', 'INSTANCE_NAME'), sys_context('USERENV', 'SERVER_HOST'), sys_context('USERENV', 'DB_NAME'), "
            "sys_context('USERENV', 'CON_NAME'), sys_context('USERENV', 'SESSION_USER'), sys_context('USERENV', 'SERVICE_NAME') FROM dual"))[0]
        metrics = [Metric("Server version", text(getattr(connection, "version", None))), Metric("Instance", text(instance)),
                   Metric("Server host", text(host)), Metric("Database", text(database)), Metric("Container", text(container)),
                   Metric("Service", text(service)), Metric("Session user", text(user))]
        details = self.catalog.optional(connection, "v$instance",
                                        "SELECT startup_time, ROUND((SYSDATE - startup_time) * 86400), status, database_status, "
                                        "instance_role FROM v$instance")
        labels = (("Started", ""), ("Uptime", "seconds"), ("Instance status", ""), ("Database status", ""), ("Instance role", ""))
        if details is None:
            metrics += [Metric(label, None, unit, CATALOG_HINT.format(view="V$INSTANCE")) for label, unit in labels]
        else:
            metrics += [Metric(label, numeric(value) if unit else text(value), unit) for (label, unit), value in zip(labels, details[0])]
        database_row = self.catalog.optional(connection, "v$database", "SELECT open_mode, log_mode, database_role FROM v$database")
        for index, label in enumerate(("Open mode", "Archive log mode", "Database role")):
            metrics.append(Metric(label, text(database_row[0][index])) if database_row
                           else Metric(label, None, restriction=CATALOG_HINT.format(view="V$DATABASE")))
        return metrics

    def sessions(self, connection: Any) -> AdministrationTable:
        return self.catalog.table(
            connection, "v$session",
            ("SID", "Serial", "User", "Status", "OS user", "Machine", "Program", "SQL ID", "Wait event", "Seconds in state"),
            "SELECT * FROM (SELECT sid, serial#, username, status, osuser, machine, program, sql_id, event, last_call_et "
            "FROM v$session WHERE type = 'USER' ORDER BY sid) WHERE ROWNUM <= 201",
            "User sessions of the connected instance.", "This login cannot read V$SESSION. " + CATALOG_HINT.format(view="V$SESSION"))

    def grants(self, connection: Any) -> AdministrationTable:
        return self.catalog.table(
            connection, "session_privs", ("Kind", "Granted"),
            "SELECT * FROM (SELECT 'Role', role FROM session_roles UNION ALL "
            "SELECT 'System privilege', privilege FROM session_privs ORDER BY 1, 2) WHERE ROWNUM <= 1001",
            "Roles and system privileges enabled in this session.", "This session cannot list its privileges.", 1000)

    def parameters(self, connection: Any) -> AdministrationTable:
        return self.catalog.table(
            connection, "v$parameter", ("Name", "Value", "Default", "Modified", "Changeable with ALTER SYSTEM", "Description"),
            "SELECT * FROM (SELECT name, display_value, isdefault, ismodified, issys_modifiable, description "
            "FROM v$parameter ORDER BY name) WHERE ROWNUM <= 1001",
            "Initialization parameters in effect for this session's container.",
            "This login cannot read V$PARAMETER. " + CATALOG_HINT.format(view="V$PARAMETER"), 1000)

    def dashboard(self, connection: Any) -> list[Metric]:
        names = {name: key for name, key, _, _ in SYSSTAT}
        placeholders = ", ".join(f":{index + 1}" for index in range(len(names)))
        stats = self.catalog.optional(connection, "v$sysstat", f"SELECT name, value FROM v$sysstat WHERE name IN ({placeholders})", list(names))
        sessions = self.catalog.optional(connection, "v$session",
                                         "SELECT COUNT(*), SUM(CASE WHEN status = 'ACTIVE' THEN 1 ELSE 0 END) FROM v$session WHERE type = 'USER'")
        waits = self.catalog.optional(connection, "v$system_wait_class",
                                      "SELECT wait_class, time_waited * 10 FROM v$system_wait_class WHERE wait_class <> 'Idle'")
        counters = {names[name]: value for name, value in stats} if stats is not None else None
        activity = dict(zip(("sessions", "active"), sessions[0])) if sessions else None
        metrics = [
            series(activity, "active", "Active user sessions", "sessions", "gauge", "Connected instance", "Sessions",
                   CATALOG_HINT.format(view="V$SESSION")),
            series(activity, "sessions", "User sessions", "sessions", "gauge", "Connected instance", "Sessions",
                   CATALOG_HINT.format(view="V$SESSION")),
        ]
        metrics += [series(counters, key, label, unit, "counter", INSTANCE, "Workload", CATALOG_HINT.format(view="V$SYSSTAT"))
                    for _, key, label, unit in SYSSTAT]
        waited = {str(name): value for name, value in waits} if waits is not None else None
        metrics += [Metric(f"Wait time: {name}", numeric(waited.get(name)) if waited is not None else None, "ms",
                           "" if waited is not None else CATALOG_HINT.format(view="V$SYSTEM_WAIT_CLASS"),
                           "wait:" + name, "counter", INSTANCE, "Waits by class")
                    for name in WAIT_CLASSES if waited is None or name in waited]
        return metrics


class OracleConnector(DbApiConnector):
    sql_dialect = "oracle"

    def schema_browser(self) -> bool:
        return True

    def metadata(self, connection: Any, request: MetadataRequest) -> MetadataPage:
        return oracle_metadata.metadata(connection, request)

    administration = OracleAdministration()
    connection_parameters = (Parameter("tcp_connect_timeout", "TCP connection timeout (seconds)", 1, 300),
                             Parameter("retry_count", "Connection retries", 0, 5),)

    tls_mode = "configurable"
    id = "oracle"
    name = "Oracle Database"
    module_name = "oracledb"
    driver = "oracledb"
    default_port = 1521
    watermark = "oracle"

    def connect(self, host: str, port: int, username: str, password: str, database: str, *, tls: VerifiedTLS | None = None,
                **driver_options: Any) -> Any:
        options = {"protocol": "tcps", "ssl_context": tls.context(), "ssl_server_dn_match": True} if tls else {}
        connection = self.api.connect(host=host, port=port, service_name=database, user=username,
                                      password=password, **{"tcp_connect_timeout": 8, **driver_options}, **options)
        connection.autocommit = True
        return connection

    def metadata_failure(self, error: BaseException) -> str:
        code = _code(error)
        if code in ACCESS_DENIED:
            return "unauthorized"
        if code in CONNECTION_LOST or "DPY-4011" in str(error) or "DPY-1001" in str(error):
            return "disconnected"
        return "failed"


plugin = OracleConnector()
