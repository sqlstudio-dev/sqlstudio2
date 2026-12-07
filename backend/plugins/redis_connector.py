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

"""Redis connector: a standalone server over TCP, browsed by key and administered through INFO sections.

Redis has no SQL. Sessions hold one native client connection; commands are sent as argument lists, never as text.
Cluster and Sentinel discovery are not supported.
"""

from datetime import datetime, timezone
from typing import Any

from app.plugins.administration import AdministrationPage, AdministrationTable, DeniedSources, Metric, bounded
from app.plugins.base import ConnectorPlugin
from app.plugins.keyspace import KeyBatch, KeyDetails
from app.plugins.parameters import CONNECT_TIMEOUT, Parameter
from app.plugins.tls import VerifiedTLS

try:
    import redis
    from redis import exceptions as redis_errors
except ImportError as error:  # pragma: no cover - depends on the environment
    redis = None
    redis_errors = None
    DRIVER_ERROR = str(error)
else:
    DRIVER_ERROR = ""

MAX_DATABASE_INDEX = 65535
#: SCAN calls per request before an empty or short batch is returned to the browser.
SCAN_ROUNDS = 8
CLIENT_LIMIT = 200
SLOWLOG_LIMIT = 128
SERVER = "Server"
ALL_DATABASES = "All logical databases"


def _denied(error: BaseException) -> bool:
    return redis_errors is not None and isinstance(error, redis_errors.NoPermissionError)


def _text(value: Any) -> Any:
    return value.decode("utf-8", "replace") if isinstance(value, (bytes, bytearray)) else value


def _number(value: Any) -> int | float | None:
    if isinstance(value, bool) or value is None:
        return None
    if isinstance(value, (int, float)):
        return value
    try:
        text = str(_text(value))
        return float(text) if any(c in text for c in ".eE") else int(text)
    except ValueError:
        return None


def _flag(value: Any, on: str, off: str) -> str | None:
    number = _number(value)
    return None if number is None else on if number else off


def _selected_database(connection: Any) -> int:
    return int(connection.connection_pool.connection_kwargs.get("db", 0) or 0)


def _database_scope(index: int) -> str:
    return f"Logical database {index}"


def _replication_gap(replication: dict[str, Any]) -> int | None:
    """The largest offset gap in bytes between this primary and a connected replica, if it has any."""
    primary = _number(replication.get("master_repl_offset"))
    offsets = [_number(value.get("offset")) for key, value in replication.items() if key.startswith("slave") and isinstance(value, dict)]
    offsets = [offset for offset in offsets if offset is not None]
    if primary is None or not offsets or replication.get("role") != "master":
        return None
    return int(max(0, primary - min(offsets)))


def _timestamp(value: Any) -> str | None:
    seconds = _number(value)
    return None if not seconds else datetime.fromtimestamp(seconds, timezone.utc).isoformat()


class RedisAdministration:
    pages = (
        AdministrationPage("cache-overview", "Cache Overview", "Management", "metrics"),
        AdministrationPage("clients", "Clients", "Management", "table"),
        AdministrationPage("memory", "Memory & Evictions", "Instance", "metrics"),
        AdministrationPage("persistence-replication", "Persistence & Replication", "Instance", "metrics"),
        AdministrationPage("slow-commands", "Slow Commands", "Performance", "table"),
        AdministrationPage("dashboard", "Dashboard", "Performance", "live"),
    )

    def __init__(self) -> None:
        self._denied = DeniedSources()

    def _info(self, connection: Any, section: str) -> dict[str, Any] | None:
        """One INFO section, or ``None`` when the login may not run it; denied sections are not asked again."""
        return self._denied.read(connection, "info:" + section, lambda: connection.info(section), _denied)

    def read(self, connection: Any, page_id: str) -> list[Metric] | AdministrationTable:
        if page_id == "clients":
            return self._clients(connection)
        if page_id == "slow-commands":
            return self._slow_commands(connection)
        sections = {"cache-overview": ("server", "clients", "stats", "memory", "keyspace", "replication"),
                    "memory": ("memory", "stats"), "persistence-replication": ("persistence", "replication"),
                    "dashboard": ("clients", "stats", "memory", "keyspace", "replication", "persistence")}.get(page_id)
        if sections is None:
            raise ValueError("Unknown administration page.")
        info = {section: self._info(connection, section) for section in sections}
        builder = {"cache-overview": self._overview, "memory": self._memory,
                   "persistence-replication": self._persistence, "dashboard": self._dashboard}[page_id]
        return builder(info, _selected_database(connection))

    # -- metric pages -----------------------------------------------------------------------------------------------

    @staticmethod
    def _metric(info: dict[str, dict[str, Any] | None], section: str, key: str, label: str, unit: str = "", *,
                kind: str = "text", scope: str = SERVER, group: str = "", value: Any = ..., absent: str = "") -> Metric:
        data = info.get(section)
        if data is None:
            return Metric(label, None, unit, f"INFO {section} is not permitted for this account", key, kind, scope, group)
        raw = data.get(key) if value is ... else value
        if raw is None:
            return Metric(label, None, unit, absent or "Not reported by this server", key, kind, scope, group)
        number = _number(raw)
        value = number if (unit or kind != "text") and number is not None else _text(raw)
        return Metric(label, value, unit, "", key, kind, scope, group)

    def _keyspace(self, info: dict[str, dict[str, Any] | None], database: int, group: str = "") -> list[Metric]:
        keyspace = info.get("keyspace")
        if keyspace is None:
            denied = "INFO keyspace is not permitted for this account"
            return [Metric("Keys", None, "keys", denied, "db.keys", "gauge", _database_scope(database), group),
                    Metric("Keys with expiry", None, "keys", denied, "db.expires", "gauge", _database_scope(database), group),
                    Metric("Keys (all databases)", None, "keys", denied, "keys.total", "gauge", ALL_DATABASES, group)]
        selected = keyspace.get(f"db{database}") or {}
        total = sum(int(_number(value.get("keys")) or 0) for name, value in keyspace.items() if name.startswith("db") and isinstance(value, dict))
        return [Metric("Keys", int(_number(selected.get("keys")) or 0), "keys", "", "db.keys", "gauge", _database_scope(database), group),
                Metric("Keys with expiry", int(_number(selected.get("expires")) or 0), "keys", "", "db.expires", "gauge", _database_scope(database), group),
                Metric("Keys (all databases)", total, "keys", "", "keys.total", "gauge", ALL_DATABASES, group)]

    def _overview(self, info: dict[str, dict[str, Any] | None], database: int) -> list[Metric]:
        m = self._metric
        return [
            m(info, "server", "redis_version", "Server version"), m(info, "server", "redis_mode", "Mode"),
            m(info, "replication", "role", "Role"), m(info, "server", "os", "Operating system"),
            m(info, "server", "tcp_port", "Port"), m(info, "server", "uptime_in_seconds", "Uptime", "seconds"),
            m(info, "clients", "connected_clients", "Connected clients", "clients"),
            m(info, "clients", "blocked_clients", "Blocked clients", "clients"),
            m(info, "clients", "maxclients", "Client limit", "clients"),
            m(info, "stats", "instantaneous_ops_per_sec", "Commands per second (server estimate)", "commands/s"),
            m(info, "stats", "total_commands_processed", "Commands processed", "commands"),
            m(info, "stats", "keyspace_hits", "Keyspace hits", "lookups"), m(info, "stats", "keyspace_misses", "Keyspace misses", "lookups"),
            m(info, "stats", "rejected_connections", "Rejected connections", "connections"),
            m(info, "memory", "used_memory", "Used memory", "bytes"), m(info, "memory", "maxmemory_policy", "Eviction policy"),
            *self._keyspace(info, database),
        ]

    def _memory(self, info: dict[str, dict[str, Any] | None], database: int) -> list[Metric]:
        m = self._metric
        memory = info.get("memory") or {}
        limit = _number(memory.get("maxmemory"))
        return [
            m(info, "memory", "used_memory", "Used memory", "bytes"), m(info, "memory", "used_memory_rss", "Resident set size", "bytes"),
            m(info, "memory", "used_memory_peak", "Peak used memory", "bytes"),
            m(info, "memory", "maxmemory", "Memory limit", "bytes", value=limit or None, absent="No limit configured"),
            m(info, "memory", "maxmemory_policy", "Eviction policy"),
            m(info, "memory", "mem_fragmentation_ratio", "Fragmentation ratio"),
            m(info, "stats", "evicted_keys", "Evicted keys", "keys"), m(info, "stats", "expired_keys", "Expired keys", "keys"),
        ]

    def _persistence(self, info: dict[str, dict[str, Any] | None], database: int) -> list[Metric]:
        m = self._metric
        persistence = info.get("persistence") or {}
        replication = info.get("replication") or {}
        role = replication.get("role")
        metrics = [
            m(info, "persistence", "rdb_last_bgsave_status", "Last snapshot result"),
            m(info, "persistence", "rdb_last_save_time", "Last successful snapshot", value=_timestamp(persistence.get("rdb_last_save_time"))),
            m(info, "persistence", "rdb_changes_since_last_save", "Changes since last snapshot", "changes"),
            m(info, "persistence", "rdb_bgsave_in_progress", "Snapshot in progress", value=_flag(persistence.get("rdb_bgsave_in_progress"), "Yes", "No")),
            m(info, "persistence", "aof_enabled", "Append-only file", value=_flag(persistence.get("aof_enabled"), "Enabled", "Disabled")),
            m(info, "persistence", "aof_last_write_status", "Last append-only write"),
            m(info, "replication", "role", "Role"),
        ]
        if role == "master":
            metrics += [m(info, "replication", "connected_slaves", "Connected replicas", "replicas"),
                        m(info, "replication", "master_repl_offset", "Replication offset", "bytes"),
                        m(info, "replication", "repl_gap", "Largest replica offset gap", "bytes", value=_replication_gap(replication),
                          absent="No connected replicas")]
        elif role == "slave":
            metrics += [m(info, "replication", "master_link_status", "Primary link"),
                        m(info, "replication", "master_last_io_seconds_ago", "Seconds since primary I/O", "seconds"),
                        m(info, "replication", "slave_repl_offset", "Replica offset", "bytes")]
        return metrics

    def _dashboard(self, info: dict[str, dict[str, Any] | None], database: int) -> list[Metric]:
        m = self._metric
        memory = info.get("memory") or {}
        replication = info.get("replication") or {}
        metrics = [
            m(info, "stats", "total_commands_processed", "Commands", "commands", kind="counter", group="Demand"),
            m(info, "stats", "total_net_input_bytes", "Network input", "bytes", kind="counter", group="Demand"),
            m(info, "stats", "total_net_output_bytes", "Network output", "bytes", kind="counter", group="Demand"),
            m(info, "clients", "connected_clients", "Connected clients", "clients", kind="gauge", group="Demand"),
            Metric("Hit ratio", None, "%", "" if info.get("stats") is not None else "INFO stats is not permitted for this account",
                   "hit_ratio", "ratio", SERVER, "Cache pressure", ("keyspace_hits", "keyspace_misses")),
            m(info, "stats", "keyspace_hits", "Keyspace hits", "lookups", kind="counter", group="Cache pressure"),
            m(info, "stats", "keyspace_misses", "Keyspace misses", "lookups", kind="counter", group="Cache pressure"),
            m(info, "stats", "evicted_keys", "Evictions", "keys", kind="counter", group="Cache pressure"),
            m(info, "memory", "used_memory", "Used memory", "bytes", kind="gauge", group="Cache pressure"),
        ]
        if _number(memory.get("maxmemory")):
            metrics.append(m(info, "memory", "maxmemory", "Memory limit", "bytes", kind="gauge", group="Cache pressure"))
        metrics += self._keyspace(info, database, "Keyspace")
        metrics.append(m(info, "persistence", "rdb_last_bgsave_status", "Last snapshot result", group="Recovery"))
        gap = _replication_gap(replication)
        if gap is not None:
            metrics.append(m(info, "replication", "repl_gap", "Largest replica offset gap", "bytes", kind="gauge", group="Recovery", value=gap))
        return metrics

    # -- table pages ------------------------------------------------------------------------------------------------

    def _clients(self, connection: Any) -> AdministrationTable:
        columns = ("ID", "Address", "Name", "User", "Database", "Age (seconds)", "Idle (seconds)", "Last command")
        clients = self._denied.read(connection, "client-list", connection.client_list, _denied)
        if clients is None:
            return AdministrationTable(columns, [], "This account may not run CLIENT LIST. Cache Overview shows the client count.", False)
        rows = [[_number(c.get("id")), c.get("addr"), c.get("name") or None, c.get("user"), _number(c.get("db")),
                 _number(c.get("age")), _number(c.get("idle")), c.get("cmd")] for c in clients[:CLIENT_LIMIT + 1]]
        return bounded(columns, rows, "Clients connected to this server, across all logical databases.", CLIENT_LIMIT)

    def _slow_commands(self, connection: Any) -> AdministrationTable:
        columns = ("ID", "Started", "Duration (µs)", "Command", "Arguments", "Client", "Client name")
        entries = self._denied.read(connection, "slowlog", lambda: connection.execute_command("SLOWLOG", "GET", SLOWLOG_LIMIT + 1), _denied)
        if entries is None:
            return AdministrationTable(columns, [], "This account may not run SLOWLOG GET.", False)
        rows = []
        for entry in entries:
            # Raw reply: id, unix time, microseconds, [command, args...], then client address and name on Redis 4+.
            identifier, started, duration, arguments, *client = list(entry) + [None] * max(0, 4 - len(entry))
            arguments = list(arguments or [])
            # Argument values can hold application data and secrets, so only the command name and the argument count are shown.
            rows.append([_number(identifier), _timestamp(started), _number(duration),
                         str(_text(arguments[0])).upper() if arguments else None, len(arguments[1:]),
                         _text(client[0]) if client else None, (_text(client[1]) or None) if len(client) > 1 else None])
        return bounded(columns, rows, "Most recent commands slower than slowlog-log-slower-than. Argument values are omitted.", SLOWLOG_LIMIT)


class RedisKeyspace:
    def scan(self, connection: Any, cursor: str, match: bytes | None, count: int) -> KeyBatch:
        position = int(cursor)
        keys: list[bytes] = []
        for _ in range(SCAN_ROUNDS):
            position, batch = connection.scan(position, match=match, count=count)
            keys.extend(batch)
            if not position or len(keys) >= count:
                break
        return KeyBatch(str(int(position)), keys)

    def describe(self, connection: Any, key: bytes) -> KeyDetails:
        kind = _text(connection.type(key))
        ttl = int(connection.pttl(key))
        # The key may expire between the two commands; -2 means it no longer exists.
        if kind == "none" or ttl == -2:
            return KeyDetails(False, None, None)
        return KeyDetails(True, kind, None if ttl < 0 else ttl)


class RedisConnector(ConnectorPlugin):
    administration = RedisAdministration()
    keyspace = RedisKeyspace()
    sql = False
    connection_parameters = (CONNECT_TIMEOUT, Parameter("socket_timeout", "Command timeout (seconds)", 1, 3600))
    tls_mode = "configurable"
    id = "redis"
    name = "Redis"
    default_port = 6379
    watermark = "redis"
    driver = "redis"

    def availability(self) -> str | None:
        return None if redis else f"Install redis to use {self.name} connections ({DRIVER_ERROR})."

    def database_error(self, database: str) -> str | None:
        if database and not (database.isascii() and database.isdecimal() and int(database) <= MAX_DATABASE_INDEX):
            return f"Enter a logical database number from 0 to {MAX_DATABASE_INDEX}, or leave it empty for database 0."
        return None

    def connect(self, host: str, port: int, username: str, password: str, database: str, *, tls: VerifiedTLS | None = None,
                **driver_options: Any) -> Any:
        if redis is None:
            raise RuntimeError(self.availability())
        problem = self.database_error(database)
        if problem:
            raise ValueError(problem)
        options: dict[str, Any] = {"socket_connect_timeout": driver_options.get("connect_timeout", 8),
                                   "socket_timeout": driver_options.get("socket_timeout", 30)}
        if tls is not None:
            options.update(ssl=True, ssl_cert_reqs="required", ssl_check_hostname=True, ssl_ca_certs=tls.caFile or None)
        # One dedicated connection: the session lock serialises its use, and SELECT state stays on it.
        client = redis.Redis(host=host, port=port, db=int(database or 0), username=username or None, password=password or None,
                             single_connection_client=True, decode_responses=False, protocol=2, **options)
        try:
            client.ping()
        except BaseException:
            client.close()
            raise
        return client

    def describe_columns(self, description: Any) -> list[dict[str, Any]]:
        return []

    def error_details(self, error: BaseException) -> dict[str, Any] | None:
        if redis_errors is None or not isinstance(error, redis_errors.RedisError):
            if isinstance(error, ValueError):
                return {"message": str(error), "code": None, "sqlState": None}
            return None
        message = str(error).strip() or type(error).__name__
        if isinstance(error, redis_errors.AuthenticationError) or message.startswith(("WRONGPASS", "invalid username-password")):
            message = "Authentication failed. Check the username and password."
        elif "DB index is out of range" in message:
            message = "The logical database does not exist on this server."
        elif isinstance(error, redis_errors.NoPermissionError):
            message = "This account is not permitted to run the command."
        return {"message": message, "code": None, "sqlState": None}

    def metadata_failure(self, error: BaseException) -> str:
        if redis_errors is None:
            return "failed"
        if isinstance(error, redis_errors.NoPermissionError):
            return "unauthorized"
        if isinstance(error, (redis_errors.ConnectionError, redis_errors.TimeoutError)):
            return "disconnected"
        return "failed"

    def visualization_capabilities(self) -> dict[str, Any]:
        return {"timeSeries": False, "supportedLiveModes": [], "serverSideAggregation": False, "timeBucketing": False,
                "incrementalQueries": False, "latestValueQueries": False, "queryCancellation": False}


plugin = RedisConnector()
