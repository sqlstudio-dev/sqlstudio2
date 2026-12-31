"""Bounded diagnostic events. Never enqueue user input, engine errors or SQL."""
import asyncio
import json
import logging
import os
import sys
import threading
import time
from collections.abc import AsyncIterator, Iterator
from contextlib import asynccontextmanager, contextmanager
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from pathlib import Path
from queue import Empty, Full, Queue
from threading import Thread
from typing import Literal
from uuid import UUID, uuid4

from fastapi import APIRouter, HTTPException, Request, Response
from pydantic import BaseModel, ConfigDict, Field, ValidationError
from starlette.concurrency import run_in_threadpool
from starlette.types import ASGIApp, Message, Receive, Scope, Send

from app.diagnostic_files import LEVELS as _LEVELS, delete_closed, log_files, log_folder, settings_directory

_log = logging.getLogger(__name__)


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
    # GENERIC_READ | GENERIC_WRITE, OPEN_EXISTING, SECURITY_SQOS_PRESENT | SECURITY_ANONYMOUS.
    for attempt in range(3):
        handle = create(pipe, 0xC0000000, 0, None, 3, 0x100000, None)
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
        # Windows can connect a client before the server enters WaitForConnectionAsync.
        # Wait for the host to accept this connection before writing and closing it.
        count = wintypes.DWORD()
        ready = ctypes.c_char()
        deadline = time.monotonic() + 0.05
        while not kernel.ReadFile(wintypes.HANDLE(handle), ctypes.byref(ready), 1, ctypes.byref(count), None):
            if ctypes.get_last_error() != 232 or time.monotonic() >= deadline:  # ERROR_NO_DATA
                return False
            time.sleep(0.001)
        if count.value != 1 or ready.value != b"R":
            return False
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
    fileEnabled: bool = True
    subfolder: str = Field(default="", pattern=r"^[A-Za-z0-9_-]{0,64}$")
    minimumLevel: str = "Information"
    categories: dict[str, str] = Field(default_factory=dict, max_length=100)
    maxFileSizeMB: int = Field(default=20, ge=1, le=1024)
    retentionDays: int = Field(default=14, ge=1, le=3650)
    maxDirectorySizeMB: int = Field(default=500, ge=1, le=102400)

    def allows(self, category: str, level: str) -> bool:
        while category and category not in self.categories:
            category = category.rpartition(".")[0]
        minimum = self.categories.get(category, self.minimumLevel)
        return self.enabled and self.fileEnabled and _LEVELS.index(level) >= _LEVELS.index(minimum)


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
        self._prefix = ""
        self._day = ""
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
        while (first := self.pending.get()) is not None:
            batch = [first]
            stopping = False
            for _ in range(127):
                try:
                    event = self.pending.get_nowait()
                except Empty:
                    break
                if event is None:
                    stopping = True
                    break
                batch.append(event)
            local: list[tuple[Event, dict[str, object]]] = []
            try:
                for event in batch:
                    frame = {"eventName": event.name, "operationId": str(event.operation), "durationMs": event.duration}
                    if event.instance and _send_to_host(event.instance, json.dumps(frame).encode("utf-8")):
                        continue
                    local.append((event, frame))
                if local:
                    self._write_files(local)
            except (OSError, ValueError, TypeError, AttributeError, OverflowError):
                with self.lock:
                    self.dropped += len(local)
                    if self.dropped == len(local):
                        _log.warning("Diagnostics unavailable. Check logging settings and directory permissions.")
            finally:
                for _ in batch:
                    self.pending.task_done()
            if stopping:
                break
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

    def _write_files(self, local: list[tuple[Event, dict[str, object]]]) -> None:
        options = self._settings()
        limit = options.maxFileSizeMB * 1024**2
        if options.maxDirectorySizeMB < options.maxFileSizeMB:
            raise ValueError("Invalid log limits")
        rows: list[tuple[datetime, bytes]] = []
        for event, frame in local:
            definition = self.catalog[event.name]
            if not options.allows(definition["category"], definition["level"]):
                continue
            data = dict(frame, timestamp=event.timestamp.isoformat(), source=definition["source"],
                        category=definition["category"], level=definition["level"], eventId=definition["id"],
                        applicationVersion=self.version, instanceId=str(self.instance), message=definition["message"],
                        exceptionType=None)
            rows.append((event.timestamp.astimezone(), (json.dumps(data, separators=(",", ":")) + "\n").encode()))
        if not rows:
            return

        folder = log_folder(self.directory, options.subfolder)
        folder.mkdir(parents=True, exist_ok=True, mode=0o700)
        index = 0
        while index < len(rows):
            now = rows[index][0]
            day = now.date().isoformat()
            if self._file is None or self._day != day or self._file.parent != folder:
                self._day = day
                self._part = 0
                self._prefix = f"SQLStudio2-{day}-{now:%H%M%S}-Backend-{os.getpid()}"
                self._file = folder / f"{self._prefix}.jsonl"
            while self._file.is_symlink() or (self._file.exists() and self._file.stat().st_size >= limit):
                self._part += 1
                self._file = folder / f"{self._prefix}_{self._part:03d}.jsonl"
            if not self._file.exists():
                self._prune(folder, options.retentionDays, options.maxDirectorySizeMB - options.maxFileSizeMB)
            with self._file.open("ab") as output:
                if os.name == "posix":
                    import fcntl
                    fcntl.flock(output, fcntl.LOCK_SH)
                size = output.tell()
                while index < len(rows) and rows[index][0].date() == now.date() and size < limit:
                    size += output.write(rows[index][1])
                    index += 1

    @staticmethod
    def _prune(folder: Path, days: int, budget_mb: int) -> None:
        cutoff = (datetime.now(timezone.utc) - timedelta(days=days)).timestamp()
        remaining = budget_mb * 1024**2
        for path in log_files(folder):
            try:
                info = path.stat()
                remaining -= info.st_size
                if remaining < 0 or info.st_mtime < cutoff:
                    delete_closed(path)
            except PermissionError:
                # The desktop host keeps active files open.
                continue


@contextmanager
def worker_errors(logger: logging.Logger) -> Iterator[None]:
    loop = asyncio.get_running_loop()
    previous_loop = loop.get_exception_handler()
    previous_thread = threading.excepthook

    def report() -> None:
        event = Event("WorkerFailed", uuid4(), None, None, datetime.now(timezone.utc))
        logger.error(event.name, extra={"event": event})

    def loop_error(source: asyncio.AbstractEventLoop, context: dict) -> None:
        report()
        if previous_loop:
            previous_loop(source, context)
        else:
            source.default_exception_handler(context)

    def thread_error(args: threading.ExceptHookArgs) -> None:
        if args.exc_type is not SystemExit:
            report()
        previous_thread(args)

    loop.set_exception_handler(loop_error)
    threading.excepthook = thread_error
    try:
        yield
    finally:
        if loop.get_exception_handler() is loop_error:
            loop.set_exception_handler(previous_loop)
        if threading.excepthook is thread_error:
            threading.excepthook = previous_thread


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
        with worker_errors(logger):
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
        self._id = request.scope.setdefault("diagnostic_id", _identifier(request.headers.get("x-operation-id")) or uuid4())
        self._instance = _identifier(request.headers.get("x-sqlstudio-instance"))
        self._started = time.monotonic()

    @property
    def duration_ms(self) -> int:
        return int((time.monotonic() - self._started) * 1000)

    def record(self, name: str) -> None:
        if self._logger:
            elapsed = self.duration_ms
            event = Event(name, self._id, self._instance, elapsed, datetime.now(timezone.utc))
            self._logger.info(name, extra={"event": event})


_ROUTES = {
    ("GET", "/api/plugins"): "PluginsLoaded",
    ("GET", "/api/connections"): "ProfilesLoaded",
    ("POST", "/api/connections"): "ProfileCreated",
    ("PUT", "/api/connections/{connection_id}"): "ProfileUpdated",
    ("DELETE", "/api/connections/{connection_id}"): "ProfileDeleted",
    ("POST", "/api/connections/import"): "ProfilesImported",
    ("DELETE", "/api/sessions/{session_id}"): "SessionClosed",
    ("POST", "/api/sessions/{session_id}/cancel"): "QueryCancelled",
    ("POST", "/api/sessions/{session_id}/metadata"): "MetadataLoaded",
    ("POST", "/api/sessions/{session_id}/time-series"): "SeriesCompleted",
    ("POST", "/api/sessions/{session_id}/administration/export"): "ExportCompleted",
    ("POST", "/api/sessions/{session_id}/administration/restore"): "RestoreAccepted",
    ("POST", "/api/migrations/executions"): "MigrationAccepted",
    ("POST", "/api/models/open"): "ModelOpened",
    ("POST", "/api/models/save"): "ModelSaved",
    ("POST", "/api/models/save-as"): "ModelSaved",
}
_GROUPS = {"/api/models": "ModelCompleted", "/api/migrations": "MigrationCompleted",
           "/api/sessions/{session_id}/administration": "AdministrationCompleted",
           "/api/sessions/{session_id}/keyspace": "KeyspaceCompleted",
           "/api/sessions/{session_id}/table-designer": "DesignerCompleted"}


class DiagnosticMiddleware:
    """Measure the full response including streaming, without inspecting its body."""
    def __init__(self, app: ASGIApp) -> None:
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if (scope["type"] != "http" or scope["method"] == "OPTIONS"
                or scope["path"] in ("/api/diagnostics/events", "/api/health")):
            await self.app(scope, receive, send)
            return
        operation = Operation(Request(scope))
        status = 500

        async def observe(message: Message) -> None:
            nonlocal status
            if message["type"] == "http.response.start":
                status = message["status"]
            await send(message)

        try:
            await self.app(scope, receive, observe)
        except Exception:
            operation.record("RequestCrashed")
            raise
        route = getattr(scope.get("route"), "path", "")
        if status >= 400:
            operation.record("RequestFailed")
        elif route:
            name = _ROUTES.get((scope["method"], route))
            if not name:
                name = next((event for prefix, event in _GROUPS.items() if route.startswith(prefix)), "ApiCompleted")
            operation.record(name)
        if operation.duration_ms >= 1000:
            operation.record("SlowRequest")


class WebEvent(BaseModel):
    model_config = ConfigDict(extra="forbid")
    eventName: Literal["ReactInitialized", "ApplicationReady", "AddConnectionRequested", "ConnectionDialogOpened",
                       "ConnectionOpenRequested", "ConnectionCancelled", "WorkspaceOpened", "WorkspaceOpenFailed",
                       "PageError", "PromiseRejected", "RenderFailed", "RenderRecovered",
                       "EditorStorageFailed", "SettingsSaved", "WebKitFailed", "WorkspaceClosed",
                       "DocumentOpened", "DocumentClosed"]
    operationId: UUID
    durationMs: int | None = Field(default=None, strict=True, ge=0, le=86400000)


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
        event = Event(frame.eventName, frame.operationId, None, frame.durationMs, datetime.now(timezone.utc))
        request.app.state.diagnostics.info(event.name, extra={"event": event})
        return Response(status_code=204)

    return router
