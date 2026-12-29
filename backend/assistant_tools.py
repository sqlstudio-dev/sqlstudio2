"""Editor tool catalog shared with the web client. Provider tool calls are untrusted and validated here."""
from __future__ import annotations

import json
import math
import re
import sys
from collections.abc import Mapping
from dataclasses import dataclass
from pathlib import Path
from typing import Any

Message = dict[str, Any]
CATALOG: Message = json.loads((Path(__file__).resolve().parent / "assistant_tools.json").read_text(encoding="utf-8"))
LIMITS: Mapping[str, int] = CATALOG["limits"]
KINDS = ("sql", "console", "model")
DATABASE_TOOLS = frozenset({"run_query", "inspect_schema"})
# The reads that share the document itself, so a proposal may build on the revision they were answered at.
DOCUMENT_READS = frozenset({"read_sql_context", "read_console_context", "read_model"})
MAX_DEPTH = 12


class ToolError(ValueError):
    """A provider tool call the editor refuses. The message is safe to show to the provider."""


@dataclass(frozen=True)
class Tool:
    name: str
    kind: str  # "read" or "proposal"
    targets: tuple[str, ...]
    description: str
    schema: Message


TOOLS: dict[str, Tool] = {
    item["name"]: Tool(item["name"], item["kind"], tuple(item["targets"]), item["description"], item["inputSchema"])
    for item in CATALOG["tools"]
}


def tools_for(kind: str) -> list[Tool]:
    return [tool for tool in TOOLS.values() if kind in tool.targets]


def instructions(kind: str) -> str:
    return CATALOG["instructions"][kind]


def encoded_size(value: object) -> int:
    return len(json.dumps(value, separators=(",", ":")).encode())


def problem(schema: Mapping[str, Any], value: object, path: str = "input", depth: int = 0) -> str | None:
    """The first violation of the catalog's JSON Schema subset, or None. Mirrors web/src/assistant/tools.ts."""
    if depth > MAX_DEPTH:
        return f"{path}: nested too deeply"
    if "anyOf" in schema:
        options = schema["anyOf"]
        op = value.get("op") if isinstance(value, dict) else None
        tagged = [option for option in options if op in option.get("properties", {}).get("op", {}).get("enum", ())]
        found = [problem(option, value, path, depth + 1) for option in (tagged or options)]
        return None if None in found else (found[0] if tagged else f"{path}: matches no allowed form")
    if "enum" in schema and value not in schema["enum"]:
        return f"{path}: expected one of {', '.join(map(str, schema['enum']))}"
    kind = schema.get("type")
    if kind == "object":
        if not isinstance(value, dict):
            return f"{path}: expected object"
        if "maxProperties" in schema and len(value) > schema["maxProperties"]:
            return f"{path}: at most {schema['maxProperties']} entries"
        missing = [name for name in schema.get("required", ()) if name not in value]
        if missing:
            return f"{path}.{missing[0]}: required"
        properties = schema.get("properties", {})
        extra = schema.get("additionalProperties", True)
        for name, item in value.items():
            if not isinstance(name, str) or len(name) > 128:
                return f"{path}: invalid property name"
            if name in properties:
                sub = properties[name]
            elif extra is False:
                return f"{path}.{name}: not allowed"
            elif isinstance(extra, dict):
                sub = extra
            else:
                continue
            found = problem(sub, item, f"{path}.{name}", depth + 1)
            if found:
                return found
        return None
    if kind == "array":
        if not isinstance(value, list):
            return f"{path}: expected array"
        if len(value) < schema.get("minItems", 0):
            return f"{path}: at least {schema['minItems']} items"
        if "maxItems" in schema and len(value) > schema["maxItems"]:
            return f"{path}: at most {schema['maxItems']} items"
        for index, item in enumerate(value):
            found = problem(schema.get("items", {}), item, f"{path}[{index}]", depth + 1)
            if found:
                return found
        return None
    if kind == "string":
        if not isinstance(value, str):
            return f"{path}: expected string"
        if len(value) < schema.get("minLength", 0):
            return f"{path}: must not be empty" if schema.get("minLength") == 1 else f"{path}: too short"
        if "maxLength" in schema and len(value) > schema["maxLength"]:
            return f"{path}: at most {schema['maxLength']} characters"
        if "pattern" in schema and not re.search(schema["pattern"], value):
            return f"{path}: invalid format"
        return None
    if kind in ("integer", "number"):
        # Integers are never converted to float here: a huge one would raise instead of being refused.
        if (isinstance(value, bool) or not isinstance(value, int | float)
                or (not math.isfinite(value) if isinstance(value, float) else abs(value) > sys.float_info.max)):
            return f"{path}: expected {kind}"
        if kind == "integer" and ((isinstance(value, float) and not value.is_integer()) or abs(value) > 2**53 - 1):
            return f"{path}: expected integer"
        if "minimum" in schema and value < schema["minimum"]:
            return f"{path}: at least {schema['minimum']}"
        if "maximum" in schema and value > schema["maximum"]:
            return f"{path}: at most {schema['maximum']}"
        return None
    if kind == "boolean" and not isinstance(value, bool):
        return f"{path}: expected boolean"
    return None


def check_call(target: str, name: object, arguments: object) -> Tool:
    """The tool a provider may call for this target, with validated arguments, or ToolError."""
    tool = TOOLS.get(name) if isinstance(name, str) else None
    if tool is None or target not in tool.targets:
        raise ToolError("unknown_tool: this editor target does not offer that tool")
    found = problem(tool.schema, arguments)
    if found:
        raise ToolError(f"invalid_input: {found}")
    if tool.kind == "proposal" and encoded_size(arguments) > LIMITS["changeBytes"]:
        raise ToolError("invalid_input: the proposal is too large; propose fewer or smaller changes")
    if tool.name in DATABASE_TOOLS and encoded_size(arguments) > LIMITS["resultBytes"]:
        raise ToolError("invalid_input: the database request is too large")
    return tool


def codex_tools(kind: str) -> list[Message]:
    return [{"type": "function", "name": tool.name, "description": tool.description, "inputSchema": tool.schema}
            for tool in tools_for(kind)]
