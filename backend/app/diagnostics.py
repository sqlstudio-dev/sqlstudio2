"""Bounded diagnostic events. Never enqueue user input, engine errors or SQL."""
import json
import logging
import os
import re
import sys
import time
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from pathlib import Path
from queue import Full, Queue
from threading import Thread
from typing import Literal
from uuid import UUID, uuid4

from fastapi import APIRouter, HTTPException, Request, Response
from pydantic import BaseModel, ConfigDict, Field, ValidationError
from starlette.concurrency import run_in_threadpool

_LEVELS = ("Trace", "Debug", "Information", "Warning", "Error", "Critical", "None")
_LOG_FILE = re.compile(r"SQLStudio2-[a-f0-9]{32}-\d{8}(?:_\d+)?\.jsonl")
_log = logging.getLogger(__name__)


def settings_directory() -> Path:
    if sys.platform == "win32":
        return Path(os.getenv("LOCALAPPDATA", Path.home() / "AppData" / "Local")) / "SQLStudio2"
    if sys.platform == "darwin":
        return Path.home() / "Library" / "Application Support" / "SQLStudio2"
    return Path(os.getenv("XDG_STATE_HOME", Path.home() / ".local" / "state")) / "SQLStudio2"


def _send_to_host(instance: UUID, payload: bytes) -> bool:
    """One local, non-impersonating pipe write, exclusively on the logging worker."""
    if sys.platform != "win32":
        return False

    import ctypes
    from ctypes import wintypes

    pipe = rf"\\.\pipe\SQLStudio2-Logs-{instance.hex}"
    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    create = kernel.CreateFileW
    create.restype = wintypes.HANDLE
    create.argtypes = [wintypes.LPCWSTR, wintypes.DWORD, wintypes.DWORD, wintypes.LPVOID,
                       wintypes.DWORD, wintypes.DWORD, wintypes.HANDLE]
    # GENERIC_WRITE, OPEN_EXISTING, SECURITY_SQOS_PRESENT | SECURITY_ANONYMOUS.
    for attempt in range(3):
        handle = create(pipe, 0x40000000, 0, None, 3, 0x100000, None)
        if handle != wintypes.HANDLE(-1).value:
            break
        if ctypes.get_last_error() not in (2, 231) or attempt == 2:
            return False
        time.sleep(0.005)

    try:
        # PIPE_NOWAIT keeps an unresponsive reader from blocking shutdown.
        mode = wintypes.DWORD(1)
        if not kernel.SetNamedPipeHandleState(wintypes.HANDLE(handle), ctypes.byref(mode), None, None):
            return False
        count = wintypes.DWORD()
        return bool(kernel.WriteFile(wintypes.HANDLE(handle), payload, len(payload),
                                     ctypes.byref(count), None)) and count.value == len(payload)
    finally:
        kernel.CloseHandle(wintypes.HANDLE(handle))


@dataclass(frozen=True)
class Event:
    name: str
    operation: UUID
    instance: UUID | None
    duration: int | None
    timestamp: datetime


class LogOptions(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    enabled: bool = True
    minimumLevel: str = "Information"
    categories: dict[str, str] = Field(default_factory=dict, max_length=100)
    maxFileSizeMB: int = Field(default=20, ge=1, le=1024)
    retentionDays: int = Field(default=14, ge=1, le=3650)
    maxDirectorySizeMB: int = Field(default=500, ge=1, le=102400)

    def allows(self, category: str, level: str) -> bool:
        while category and category not in self.categories:
            category = category.rpartition(".")[0]
        minimum = self.categories.get(category, self.minimumLevel)
        return self.enabled and _LEVELS.index(level) >= _LEVELS.index(minimum)


class DiagnosticHandler(logging.Handler):
    """Owned by FastAPI's lifespan. Only catalogued events reach the worker."""

    def __init__(self, directory: Path, version: str) -> None:
        super().__init__()
        self.directory = directory
        self.version = version
        self.catalog = json.loads(Path(__file__).with_suffix(".json").read_text(encoding="utf-8"))
        self.instance = uuid4()
        self.pending: Queue[Event | None] = Queue(maxsize=10000)
        self.dropped = 0
        self._part = 0
        self._file: Path | None = None
        self._options = LogOptions()
        self._modified: int | None = None
        self._worker = Thread(target=self._write, name="diagnostics")
        self._worker.start()

    def emit(self, record: logging.LogRecord) -> None:
        event = getattr(record, "event", None)
        if event is None and record.levelno >= logging.WARNING and record.name != __name__:
            # Existing application loggers can include SQL or paths. Keep only the subsystem and severity.
            migration = record.name.startswith("app.migration.")
            if record.levelno >= logging.ERROR:
                name = "MigrationFailed" if migration else "BackendError"
            else:
                name = "MigrationWarning" if migration else "BackendWarning"
            event = Event(name, uuid4(), None, None, datetime.now(timezone.utc))
        if not isinstance(event, Event) or event.name not in self.catalog:
            return
        try:
            self.pending.put_nowait(event)
        except Full:
            self.dropped += 1

    def stop(self) -> None:
        self.pending.put(None)
        self._worker.join()
        self.close()

    def _write(self) -> None:
        while (event := self.pending.get()) is not None:
            try:
                definition = self.catalog[event.name]
                frame = {"eventName": event.name, "operationId": str(event.operation), "durationMs": event.duration}
                if event.instance and _send_to_host(event.instance, json.dumps(frame).encode("utf-8")):
                    continue
                self._write_file(event, frame, definition)
            except (OSError, ValueError, TypeError, AttributeError, OverflowError):
                self.dropped += 1
                if self.dropped == 1:
                    _log.warning("Diagnostics unavailable. Check logging settings and directory permissions.")
            finally:
                self.pending.task_done()
        self.pending.task_done()

    def _settings(self) -> LogOptions:
        config = self.directory / "logging.json"
        try:
            info = config.stat()
        except FileNotFoundError:
            if self._modified is not None:
                self._options = LogOptions()
                self._modified = None
            return self._options
        if info.st_size > 16384:
            raise ValueError("Invalid logging settings")
        if info.st_mtime_ns != self._modified:
            self._options = LogOptions.model_validate_json(config.read_bytes())
            self._modified = info.st_mtime_ns
        return self._options

    def _write_file(self, event: Event, frame: dict[str, object], definition: dict[str, str]) -> None:
        options = self._settings()
        if not options.allows(definition["category"], definition["level"]):
            return

        size = options.maxFileSizeMB
        if options.maxDirectorySizeMB < size:
            raise ValueError("Invalid log limits")
        folder = self.directory / "Logs"
        folder.mkdir(parents=True, exist_ok=True, mode=0o700)
        prefix = f"SQLStudio2-{self.instance.hex}-{event.timestamp:%Y%m%d}"
        if self._file is None or not self._file.name.startswith(prefix) or not self._file.exists():
            self._part = 0
            self._file = folder / f"{prefix}.jsonl"
        if self._file.exists() and self._file.stat().st_size >= size * 1024**2:
            self._part += 1
            self._file = folder / f"{prefix}_{self._part:03d}.jsonl"
        if not self._file.exists():
            self._prune(folder, options.retentionDays, options.maxDirectorySizeMB - size)
        data = dict(frame, timestamp=event.timestamp.isoformat(), source=definition["source"],
                    category=definition["category"], level=definition["level"], eventId=definition["id"],
                    applicationVersion=self.version, instanceId=str(self.instance), message=definition["message"],
                    exceptionType=None)
        with self._file.open("a", encoding="utf-8") as output:
            output.write(json.dumps(data, separators=(",", ":")) + "\n")

    @staticmethod
    def _prune(folder: Path, days: int, budget_mb: int) -> None:
        cutoff = (datetime.now(timezone.utc) - timedelta(days=days)).timestamp()
        remaining = budget_mb * 1024**2
        files = [path for path in folder.glob("SQLStudio2-*.jsonl")
                 if _LOG_FILE.fullmatch(path.name) and not path.is_symlink()]
        for path in sorted(files, key=lambda item: item.stat().st_mtime, reverse=True):
            try:
                info = path.stat()
                remaining -= info.st_size
                if remaining < 0 or info.st_mtime < cutoff:
                    path.unlink(missing_ok=True)
            except PermissionError:
                # The desktop host keeps active files open.
                continue


@asynccontextmanager
async def diagnostic_session(version: str) -> AsyncIterator[logging.Logger]:
    logger = logging.Logger("sqlstudio.diagnostics", logging.INFO)
    try:
        handler = await run_in_threadpool(DiagnosticHandler, settings_directory(), version)
    except (OSError, ValueError):
        _log.warning("Cannot initialize the diagnostic event catalog.")
        yield logger
        return

    sources = (logger, logging.getLogger("app"), logging.getLogger("endless"))
    for source in sources:
        source.addHandler(handler)
    try:
        logger.info("BackendStarted", extra={"event": Event("BackendStarted", uuid4(), None, None, datetime.now(timezone.utc))})
        yield logger
    finally:
        logger.info("BackendStopped", extra={"event": Event("BackendStopped", uuid4(), None, None, datetime.now(timezone.utc))})
        for source in sources:
            source.removeHandler(handler)
        await run_in_threadpool(handler.stop)


def _identifier(value: str | None) -> UUID | None:
    try:
        return UUID(value) if value and len(value) in (32, 36) else None
    except ValueError:
        return None


class Operation:
    def __init__(self, request: Request) -> None:
        self._logger: logging.Logger | None = getattr(request.app.state, "diagnostics", None)
        self._id = _identifier(request.headers.get("x-operation-id")) or uuid4()
        self._instance = _identifier(request.headers.get("x-sqlstudio-instance"))
        self._started = time.monotonic()

    def record(self, name: str) -> None:
        if self._logger:
            elapsed = int((time.monotonic() - self._started) * 1000)
            event = Event(name, self._id, self._instance, elapsed, datetime.now(timezone.utc))
            self._logger.info(name, extra={"event": event})


class WebEvent(BaseModel):
    model_config = ConfigDict(extra="forbid")
    eventName: Literal["ReactInitialized", "ApplicationReady", "AddConnectionRequested", "ConnectionDialogOpened",
                       "ConnectionOpenRequested", "ConnectionCancelled", "WorkspaceOpened", "WorkspaceOpenFailed"]
    operationId: UUID


def create_diagnostics_router(origins: list[str]) -> APIRouter:
    router = APIRouter()

    @router.post("/api/diagnostics/events", status_code=204)
    async def receive(request: Request) -> Response:
        origin = request.headers.get("origin")
        native = origin is None and request.headers.get("x-sqlstudio-native") == "1"
        if not native and origin not in origins:
            raise HTTPException(403, "Unknown diagnostics origin")
        body = bytearray()
        async for chunk in request.stream():
            if len(body) + len(chunk) > 512:
                raise HTTPException(413, "Event too large")
            body.extend(chunk)
        try:
            frame = WebEvent.model_validate_json(body)
        except ValidationError as error:
            raise HTTPException(400, "Invalid diagnostic event") from error
        event = Event(frame.eventName, frame.operationId, None, None, datetime.now(timezone.utc))
        request.app.state.diagnostics.info(event.name, extra={"event": event})
        return Response(status_code=204)

    return router
