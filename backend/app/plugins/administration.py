"""Optional read-only administration pages supplied by a connector."""

from dataclasses import dataclass
from typing import Any, Literal, Protocol


@dataclass(frozen=True)
class AdministrationPage:
    id: str
    label: str
    group: str
    kind: Literal["metrics", "table", "server", "variables", "dashboard", "instrumentation", "export", "restore", "planned"] = "metrics"
    views: tuple[tuple[str, str], ...] = ()


@dataclass(frozen=True)
class Metric:
    label: str
    value: str | int | None
    unit: str = ""
    restriction: str = ""


@dataclass(frozen=True)
class AdministrationTable:
    columns: tuple[str, ...]
    rows: list[list[str | int | None]]
    scope: str
    truncated: bool


class AdministrationProvider(Protocol):
    pages: tuple[AdministrationPage, ...]

    def read(self, connection: Any, page_id: str) -> list[Metric] | AdministrationTable: ...
