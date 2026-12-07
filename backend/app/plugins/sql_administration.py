"""Catalog-query helpers shared by the administration providers of DB-API connectors."""

from collections.abc import Callable, Sequence
from datetime import datetime, timedelta
from decimal import Decimal
from typing import Any

from app.plugins.administration import AdministrationTable, DeniedSources, Metric, MetricKind, bounded


def numeric(value: Any) -> int | float | None:
    """A chartable number from a driver value, or ``None`` when it is not one."""
    if value is None or isinstance(value, bool):
        return None
    if isinstance(value, int):
        return value
    if isinstance(value, (float, Decimal)):
        return int(value) if value == int(value) else float(value)
    if isinstance(value, timedelta):
        return value.total_seconds()
    try:
        text = value.decode() if isinstance(value, (bytes, bytearray)) else str(value)
        return float(text) if any(c in text for c in ".eE") else int(text)
    except (TypeError, ValueError):
        return None


def text(value: Any) -> str | None:
    if value is None:
        return None
    if isinstance(value, (bytes, bytearray)):
        return value.decode("utf-8", "replace")
    if isinstance(value, datetime):
        return value.isoformat()
    return str(value)


class SqlCatalog:
    """Runs read-only catalog queries on a session connection and remembers sources the login may not read."""

    def __init__(self, denied: Callable[[BaseException], bool]) -> None:
        self.denied = denied
        self._sources = DeniedSources()

    @staticmethod
    def rows(connection: Any, sql: str, params: Sequence[Any] | dict[str, Any] | None = None, limit: int | None = None) -> list[tuple[Any, ...]]:
        cursor = connection.cursor()
        try:
            if params:
                cursor.execute(sql, params)
            else:
                cursor.execute(sql)
            return [tuple(row) for row in (cursor.fetchmany(limit) if limit else cursor.fetchall())]
        finally:
            cursor.close()

    @staticmethod
    def records(connection: Any, sql: str, limit: int | None = None) -> list[dict[str, Any]]:
        """Rows keyed by column name, for sources whose columns differ between server versions."""
        cursor = connection.cursor()
        try:
            cursor.execute(sql)
            names = [column[0] for column in cursor.description or ()]
            rows = cursor.fetchmany(limit) if limit else cursor.fetchall()
            return [dict(zip(names, row)) for row in rows]
        finally:
            cursor.close()

    def optional(self, connection: Any, source: str, sql: str, params: Sequence[Any] | dict[str, Any] | None = None,
                 limit: int | None = None) -> list[tuple[Any, ...]] | None:
        """Rows of an optional source, or ``None`` when the login may not read it (then it is not queried again)."""
        return self._sources.read(connection, source, lambda: self.rows(connection, sql, params, limit), self.denied)

    def optional_records(self, connection: Any, source: str, sql: str, limit: int | None = None) -> list[dict[str, Any]] | None:
        return self._sources.read(connection, source, lambda: self.records(connection, sql, limit), self.denied)

    def table(self, connection: Any, source: str, columns: tuple[str, ...], sql: str, scope: str, denied_scope: str,
              limit: int = 200, params: Sequence[Any] | dict[str, Any] | None = None) -> AdministrationTable:
        rows = self.optional(connection, source, sql, params, limit + 1)
        if rows is None:
            return AdministrationTable(columns, [], denied_scope, False)
        return bounded(columns, rows, scope, limit)


def series(values: dict[str, Any] | None, key: str, label: str, unit: str, kind: MetricKind, scope: str, group: str, denied: str) -> Metric:
    """One live-page metric from a row of named values; ``values=None`` means the source was not readable."""
    if values is None:
        return Metric(label, None, unit, denied, key, kind, scope, group)
    number = numeric(values.get(key))
    return Metric(label, number, unit, "" if number is not None else "Not reported by this server", key, kind, scope, group)
