"""Common DB-API metadata and availability checks for optional SQL drivers."""

from functools import cached_property
from importlib import import_module
from types import ModuleType
from typing import Any

from app.plugins.base import ConnectorPlugin


class DbApiConnector(ConnectorPlugin):
    module_name: str

    @cached_property
    def api(self) -> ModuleType:
        return import_module(self.module_name)

    def availability(self) -> str | None:
        try:
            self.api
        except (ImportError, OSError):
            return f"Install {self.driver} to enable {self.name}."
        return None

    def describe_columns(self, description: Any) -> list[dict[str, Any]]:
        columns = []
        for name, code, *_ in description:
            native = self.type_name(code)
            columns.append({"name": name, "type": native, "kind": column_kind(native)})
        return columns

    def type_name(self, code: Any) -> str:
        return getattr(code, "__name__", None) or getattr(code, "name", None) or str(code if code is not None else "unknown")

    def error_details(self, error: BaseException) -> dict[str, Any] | None:
        if not isinstance(error, self.api.Error):
            return None
        return {"message": str(error), "code": None, "sqlState": None}

    def next_result(self, cursor: Any) -> bool:
        # Many single-statement drivers omit nextset or expose a stub that raises.
        return False


def column_kind(native: str) -> str:
    name = native.lower().removeprefix("db_type_")
    if "timestamp" in name or "datetime" in name:
        return "timestamp"
    if name in ("time", "date"):
        return name
    if "bool" in name:
        return "boolean"
    if any(token in name for token in ("int", "float", "decimal", "number", "double", "real", "numeric")):
        return "number"
    if any(token in name for token in ("str", "char", "text")):
        return "string"
    if any(token in name for token in ("binary", "bytes", "blob", "raw")):
        return "binary"
    return "other"
