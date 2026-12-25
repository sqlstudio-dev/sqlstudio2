"""Local diagnostics storage shared by FastAPI and the isolated WebKit helper."""
from __future__ import annotations

import json
import os
import re
import subprocess
import sys
import tempfile
import zipfile
from collections.abc import Iterator
from datetime import datetime
from typing import BinaryIO
from pathlib import Path

LOG_FILE = re.compile(
    r"SQLStudio2-(?:[a-f0-9]{32}-[0-9]{8}|[0-9]{4}-[0-9]{2}-[0-9]{2}-[0-9]{6}-(?:Desktop|Backend)-[0-9]+)"
    r"(?:_[0-9]+)?\.jsonl"
)
LEVELS = ("Trace", "Debug", "Information", "Warning", "Error", "Critical", "None")
DEFAULTS = {"enabled": True, "minimumLevel": "Information", "categories": {}, "fileEnabled": True,
            "subfolder": "", "maxFileSizeMB": 20, "retentionDays": 14, "maxDirectorySizeMB": 500}


def settings_directory() -> Path:
    if sys.platform == "win32":
        return Path(os.getenv("LOCALAPPDATA", Path.home() / "AppData" / "Local")) / "SQLStudio2"
    if sys.platform == "darwin":
        return Path.home() / "Library" / "Application Support" / "SQLStudio2"
    return Path(os.getenv("XDG_STATE_HOME", Path.home() / ".local" / "state")) / "SQLStudio2"


def linked(path: Path) -> bool:
    return path.is_symlink() or getattr(path, "is_junction", lambda: False)()


def log_folder(root: Path, subfolder: str) -> Path:
    if not re.fullmatch(r"[A-Za-z0-9_-]{0,64}", subfolder):
        raise ValueError("Invalid log subfolder")
    folder = root / "Logs" / subfolder
    if linked(root / "Logs") or linked(folder):
        raise ValueError("Linked log folder")
    return folder


def log_files(folder: Path) -> list[Path]:
    files = [path for path in folder.glob("SQLStudio2-*.jsonl")
             if LOG_FILE.fullmatch(path.name) and not path.is_symlink() and path.is_file()]
    return sorted(files, key=lambda item: item.stat().st_mtime_ns, reverse=True)


def delete_closed(path: Path) -> bool:
    """Coordinate retention and the desktop panel with the backend writer."""
    try:
        if os.name == "posix":
            import fcntl
            with path.open("rb") as stream:
                fcntl.flock(stream, fcntl.LOCK_EX | fcntl.LOCK_NB)
                path.unlink()
        else:
            path.unlink()
    except (BlockingIOError, PermissionError):
        return False
    except FileNotFoundError:
        pass
    return True


def validate(settings: dict) -> dict:
    """The desktop helper runs with the system Python, without Pydantic."""
    if not isinstance(settings, dict) or settings.keys() - DEFAULTS.keys():
        raise ValueError("Unknown settings")
    values = {**DEFAULTS, **settings}
    if (any(type(values[key]) is not type(value) for key, value in DEFAULTS.items())
            or values["minimumLevel"] not in LEVELS or len(values["categories"]) > 100
            or any(level not in LEVELS for level in values["categories"].values())
            or not 1 <= values["retentionDays"] <= 3650 or values["maxFileSizeMB"] > 1024
            or not 1 <= values["maxFileSizeMB"] <= values["maxDirectorySizeMB"] <= 102400
            or len(json.dumps(values)) > 16384):
        raise ValueError("Invalid settings")
    return values


def reverse_lines(stream: BinaryIO, end: int) -> Iterator[tuple[int, bytes]]:
    """Yield the exclusive end offset and content of each line, newest first."""
    position = end
    suffix = b""
    while position:
        size = min(position, 65536)
        position -= size
        stream.seek(position)
        block = stream.read(size)
        lines = block.split(b"\n")
        lines[-1] += suffix
        for line in reversed(lines[1:]):
            if 0 < len(line) <= 4096:
                yield end, line
            end -= len(line) + 1
        suffix = lines[0][:4097]
        end = position + len(lines[0])
    if 0 < len(suffix) <= 4096:
        yield end, suffix


def read_page(files: list[Path], args: dict, result: dict) -> None:
    def instant(value: str) -> datetime:
        parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
        if parsed.tzinfo is None:
            raise ValueError("Missing timezone")
        return parsed

    start = instant(args["from"]) if "from" in args else None
    until = instant(args["until"]) if "until" in args else None
    cursor = args.get("cursor")
    if start and until and start >= until:
        raise ValueError("Invalid time range")
    # Keep replies within the WebKit transport's 64 KiB frame limit.
    available = 64000 - len(json.dumps(result))
    rows = result["entries"]
    for path in files:
        if cursor and cursor["file"] != path.name:
            continue
        length = path.stat().st_size
        end = min(length, cursor["offset"]) if cursor else length
        cursor = None
        if type(end) is not int or end < 0:
            raise ValueError("Invalid offset")
        with path.open("rb") as stream:
            for offset, line in reverse_lines(stream, end):
                try:
                    row = json.loads(line)
                    if not isinstance(row, dict) or not isinstance(row.get("timestamp"), str):
                        continue
                    timestamp = instant(row["timestamp"])
                    if (start and timestamp < start) or (until and timestamp >= until):
                        continue
                    available -= len(json.dumps(row, allow_nan=False)) + 1
                except (ValueError, RecursionError):
                    continue
                if available < 0:
                    result["next"] = {"file": path.name, "offset": offset}
                    break
                rows.append(row)
        if "next" in result:
            break
    rows.sort(key=lambda row: instant(row["timestamp"]), reverse=True)


def desktop_reply(request_id: str, args: dict) -> dict:
    return {"id": request_id, **desktop_request(args)}


def desktop_request(args: dict) -> dict:
    """Only invoked over private desktop stdio. No paths supplied by the page."""
    root = settings_directory()
    config = root / "logging.json"
    action = args["action"]
    if action == "save":
        settings = validate(args["settings"])
    elif config.exists():
        if config.stat().st_size > 16384:
            raise ValueError("Invalid settings")
        settings = validate(json.loads(config.read_text(encoding="utf-8")))
    else:
        settings = DEFAULTS
    folder = log_folder(root, settings["subfolder"])
    files = log_files(folder)
    exported = None
    if action == "save":
        folder.mkdir(parents=True, exist_ok=True, mode=0o700)
        output = tempfile.NamedTemporaryFile(dir=root, delete=False)
        temporary = Path(output.name)
        try:
            with output:
                output.write(json.dumps(settings).encode())
            temporary.replace(config)
        finally:
            temporary.unlink(missing_ok=True)
    elif action == "clear":
        if args.get("folder") != str(folder):
            raise ValueError("Log folder changed")
        files = [path for path in files if not delete_closed(path)]
    elif action == "open":
        folder.mkdir(parents=True, exist_ok=True, mode=0o700)
        subprocess.run(["open" if sys.platform == "darwin" else "xdg-open", str(folder.absolute())],
                       check=True, timeout=4, stdout=subprocess.DEVNULL, stdin=subprocess.DEVNULL)
    elif action == "export":
        folder.mkdir(parents=True, exist_ok=True, mode=0o700)
        prefix = datetime.now().strftime("SQLStudio2-%Y-%m-%d-%H%M%S-")
        with tempfile.NamedTemporaryFile(dir=folder, prefix=prefix, suffix=".zip", delete=False) as output:
            exported = output.name
            try:
                with zipfile.ZipFile(output, "w", zipfile.ZIP_DEFLATED) as archive:
                    for path in files:
                        archive.write(path, path.name)
            except Exception:
                Path(exported).unlink(missing_ok=True)
                raise
    elif action != "read":
        raise ValueError("Invalid action")

    catalog = json.loads(Path(__file__).with_name("diagnostics.json").read_text(encoding="utf-8"))
    categories = sorted({part for event in catalog.values()
                         for part in (event["category"], event["category"].split(".")[0])})
    result = dict(settings=settings, defaults=DEFAULTS, categories=categories, folder=str(folder),
                  entries=[], exported=exported)
    read_page(files, args, result)
    return result
