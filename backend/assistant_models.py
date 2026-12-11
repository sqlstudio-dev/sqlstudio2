"""Model lists for the composer's picker, as each provider reports them for the signed-in account."""
from __future__ import annotations

import re
from collections.abc import Iterable
from typing import Any

Message = dict[str, Any]
MAX_MODELS = 64
MODEL = re.compile(r"[A-Za-z0-9][A-Za-z0-9._:/\[\]-]{0,99}")
EFFORT = re.compile(r"[a-z]{1,20}")


class ModelError(ValueError):
    """Public error code for a model choice the page sent."""


def model_choice(args: Message) -> tuple[str | None, str | None]:
    """The optional model and reasoning effort of a request; the provider decides whether the account may use them."""
    model, effort = args.get("model"), args.get("effort")
    if model is not None and (not isinstance(model, str) or not MODEL.fullmatch(model)):
        raise ModelError("bad_model")
    if effort is not None and (not isinstance(effort, str) or not EFFORT.fullmatch(effort)):
        raise ModelError("bad_effort")
    return model, effort


def _text(value: object, limit: int) -> str:
    return value[:limit] if isinstance(value, str) else ""


def clean_models(models: Iterable[Message]) -> list[Message]:
    """Bounded, well-formed entries only: {id, name, description?, efforts?, defaultEffort?, isDefault?}."""
    result: list[Message] = []
    seen: set[str] = set()
    for model in models:
        ident = model.get("id")
        if not isinstance(ident, str) or not MODEL.fullmatch(ident) or ident in seen:
            continue
        seen.add(ident)
        entry: Message = {"id": ident, "name": _text(model.get("name"), 100) or ident}
        if description := _text(model.get("description"), 200):
            entry["description"] = description
        efforts = [e for e in model.get("efforts") or [] if isinstance(e, str) and EFFORT.fullmatch(e)][:10]
        if efforts:
            entry["efforts"] = efforts
            if model.get("defaultEffort") in efforts:
                entry["defaultEffort"] = model["defaultEffort"]
        if model.get("isDefault") is True:
            entry["isDefault"] = True
        result.append(entry)
        if len(result) >= MAX_MODELS:
            break
    return result
