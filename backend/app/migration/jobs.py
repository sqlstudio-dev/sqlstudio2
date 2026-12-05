"""Background jobs of the migration wizard: unique ids, explicit start / status / cancel, and cooperative cancellation.

The backend is authoritative: a job keeps running when the page that started it goes away, and the wizard reconciles
against :meth:`JobRunner.get` when it comes back. Starting a job with a ``key`` that a live or finished job already has
returns that job instead of starting a second one, so repeated submissions are harmless.
"""

import logging
import threading
from collections import OrderedDict, deque
from collections.abc import Callable, Iterable
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field
from datetime import datetime, timezone
from time import monotonic
from typing import Any
from uuid import uuid4

log = logging.getLogger(__name__)

#: ``running`` and ``cancelling`` are live; the others are final.
FINAL_STATUSES = frozenset({"cancelled", "completed", "completed-with-warnings", "failed"})
MAX_LOG_ENTRIES = 1000


class JobCancelled(Exception):
    """Raised inside a job's work by :meth:`JobControl.check_cancelled` after a cancel request."""


class JobConflict(RuntimeError):
    """Another live job already uses one of the requested sessions."""


def _timestamp() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds")


@dataclass
class Job:
    id: str
    kind: str
    key: str
    sessions: tuple[str, ...]
    status: str = "running"
    created_at: str = field(default_factory=_timestamp)
    finished_at: str | None = None
    started: float = field(default_factory=monotonic)
    elapsed: float | None = None
    completed: int = 0
    total: int | None = None
    current: str | None = None
    warnings: int = 0
    errors: int = 0
    log: deque[dict[str, str]] = field(default_factory=lambda: deque(maxlen=MAX_LOG_ENTRIES))
    result: dict[str, Any] | None = None
    error: str | None = None
    cancel_requested: threading.Event = field(default_factory=threading.Event)

    def to_json(self, include_result: bool) -> dict[str, Any]:
        elapsed = self.elapsed if self.elapsed is not None else monotonic() - self.started
        data: dict[str, Any] = {
            "id": self.id, "kind": self.kind, "key": self.key, "status": self.status, "createdAt": self.created_at,
            "finishedAt": self.finished_at, "elapsedMs": round(elapsed * 1000),
            "progress": {"completed": self.completed, "total": self.total, "current": self.current},
            "warnings": self.warnings, "errors": self.errors, "log": list(self.log), "error": self.error,
        }
        if include_result and self.status in FINAL_STATUSES:
            data["result"] = self.result
        return data


class JobControl:
    """What a job's work function may do: report progress and log lines, and stop when cancelled."""

    def __init__(self, job: Job, lock: threading.Lock) -> None:
        self._job = job
        self._lock = lock

    def log(self, level: str, message: str) -> None:
        with self._lock:
            self._job.log.append({"at": _timestamp(), "level": level, "message": message})
            if level == "warning":
                self._job.warnings += 1
            elif level == "error":
                self._job.errors += 1

    def progress(self, completed: int, total: int | None = None, current: str | None = None) -> None:
        with self._lock:
            self._job.completed = completed
            if total is not None:
                self._job.total = total
            self._job.current = current

    @property
    def cancelled(self) -> bool:
        return self._job.cancel_requested.is_set()

    def check_cancelled(self) -> None:
        if self.cancelled:
            raise JobCancelled()


Work = Callable[[JobControl], dict[str, Any]]


class JobRunner:
    def __init__(self, max_workers: int = 2, retain: int = 64) -> None:
        self._executor = ThreadPoolExecutor(max_workers=max_workers, thread_name_prefix="migration-job")
        self._jobs: OrderedDict[str, Job] = OrderedDict()
        self._lock = threading.Lock()
        self._retain = retain

    def start(self, kind: str, key: str, sessions: Iterable[str], work: Work) -> tuple[Job, bool]:
        """Start ``work`` as a job, or return the existing job with ``key`` that is live or succeeded. Returns ``(job, created)``."""
        sessions = tuple(sessions)
        with self._lock:
            for job in self._jobs.values():
                if job.key == key and job.status not in ("failed", "cancelled"):
                    return job, False
            for job in self._jobs.values():
                if job.status not in FINAL_STATUSES and set(job.sessions) & set(sessions):
                    raise JobConflict(f"A {job.kind} job is already running on this connection. Wait for it or cancel it first.")
            job = Job(id=str(uuid4()), kind=kind, key=key, sessions=sessions)
            self._jobs[job.id] = job
            self._prune()
        self._executor.submit(self._run, job, work)
        return job, True

    def _prune(self) -> None:
        finished = [job_id for job_id, job in self._jobs.items() if job.status in FINAL_STATUSES]
        for job_id in finished[:max(0, len(self._jobs) - self._retain)]:
            del self._jobs[job_id]

    def _run(self, job: Job, work: Work) -> None:
        control = JobControl(job, self._lock)
        try:
            result = work(control)
        except JobCancelled:
            self._finish(job, "cancelled", None, "Cancelled before it finished; results read so far were discarded.")
        except Exception as error:  # the work's own failures are reported to the wizard, never raised into the pool
            log.exception("Migration job %s (%s) failed", job.id, job.kind)
            self._finish(job, "failed", None, str(error) or type(error).__name__)
        else:
            self._finish(job, "completed-with-warnings" if job.warnings or job.errors else "completed", result, None)

    def _finish(self, job: Job, status: str, result: dict[str, Any] | None, error: str | None) -> None:
        with self._lock:
            job.status, job.result, job.error = status, result, error
            job.finished_at = _timestamp()
            job.elapsed = monotonic() - job.started
            job.current = None
            if error:
                job.log.append({"at": job.finished_at, "level": "error" if status == "failed" else "info", "message": error})

    def get(self, job_id: str) -> dict[str, Any] | None:
        with self._lock:
            job = self._jobs.get(job_id)
            return job.to_json(include_result=True) if job else None

    def status(self, job_id: str) -> dict[str, Any] | None:
        with self._lock:
            job = self._jobs.get(job_id)
            return job.to_json(include_result=False) if job else None

    def cancel(self, job_id: str) -> dict[str, Any] | None:
        """Request cooperative cancellation; the job reports ``cancelling`` until its work stops."""
        with self._lock:
            job = self._jobs.get(job_id)
            if job is None:
                return None
            if job.status == "running":
                job.status = "cancelling"
                job.cancel_requested.set()
            return job.to_json(include_result=False)

    def busy_sessions(self) -> set[str]:
        with self._lock:
            return {session for job in self._jobs.values() if job.status not in FINAL_STATUSES for session in job.sessions}

    def shutdown(self) -> None:
        with self._lock:
            for job in self._jobs.values():
                job.cancel_requested.set()
        self._executor.shutdown(wait=False, cancel_futures=True)
