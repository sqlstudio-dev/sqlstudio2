"""Optional read-only administration pages supplied by a connector."""

from collections.abc import Callable
from dataclasses import dataclass
from typing import Any, Literal, Protocol, TypeVar
from weakref import WeakKeyDictionary

PageKind = Literal["metrics", "table", "server", "variables", "dashboard", "live", "instrumentation", "export", "restore", "planned"]
#: ``text`` is shown as-is; a ``gauge`` is charted as read; a ``counter`` is charted as a rate between samples;
#: a ``ratio`` is ``100 * Δparts[0] / (Δparts[0] + Δparts[1])`` between samples, unavailable for an empty denominator.
MetricKind = Literal["text", "gauge", "counter", "ratio"]


@dataclass(frozen=True)
class AdministrationPage:
    id: str
    label: str
    group: str
    kind: PageKind = "metrics"
    views: tuple[tuple[str, str], ...] = ()


@dataclass(frozen=True)
class Metric:
    label: str
    value: str | int | float | None
    unit: str = ""
    restriction: str = ""
    #: Stable key for history and charts; the label may change independently.
    id: str = ""
    kind: MetricKind = "text"
    #: What the figure covers, such as "Server", "Logical database 0" or "Visible sessions".
    scope: str = ""
    #: Section heading on a live page.
    group: str = ""
    #: Counter ids a ``ratio`` metric is computed from.
    parts: tuple[str, ...] = ()


@dataclass(frozen=True)
class AdministrationTable:
    columns: tuple[str, ...]
    rows: list[list[str | int | None]]
    scope: str
    truncated: bool


class AdministrationProvider(Protocol):
    pages: tuple[AdministrationPage, ...]

    def read(self, connection: Any, page_id: str) -> list[Metric] | AdministrationTable: ...


def cell(value: Any) -> str | int | None:
    """A JSON-friendly table cell: integers stay numbers, booleans read Yes/No, everything else becomes bounded text."""
    if isinstance(value, bool):
        return "Yes" if value else "No"
    if value is None or isinstance(value, int):
        return value
    if isinstance(value, (bytes, bytearray)):
        value = value.decode("utf-8", "replace")
    return str(value)[:2048]


def bounded(columns: tuple[str, ...], rows: list[Any], scope: str, limit: int) -> AdministrationTable:
    """A table of at most ``limit`` rows from a sample of ``limit + 1`` rows, flagging the excess as truncated."""
    return AdministrationTable(columns, [[cell(value) for value in row] for row in rows[:limit]], scope, len(rows) > limit)


T = TypeVar("T")


class DeniedSources:
    """Remembers, per connection, which optional sources the login may not read, so polling does not repeat denied queries.

    A reconnect opens a new connection object and therefore rediscovers what is readable.
    """

    def __init__(self) -> None:
        self._denied: WeakKeyDictionary[Any, set[str]] = WeakKeyDictionary()

    def _entry(self, connection: Any) -> set[str]:
        try:
            return self._denied.setdefault(connection, set())
        except TypeError:  # Not weak-referenceable: an object id could be reused, so nothing is remembered.
            return set()

    def read(self, connection: Any, source: str, query: Callable[[], T], denied: Callable[[BaseException], bool]) -> T | None:
        """Run ``query`` unless ``source`` was denied before; returns ``None`` when it is (or now becomes) denied."""
        entry = self._entry(connection)
        if source in entry:
            return None
        try:
            return query()
        except Exception as error:
            if not denied(error):
                raise
            entry.add(source)
            return None

    def is_denied(self, connection: Any, source: str) -> bool:
        return source in self._entry(connection)
