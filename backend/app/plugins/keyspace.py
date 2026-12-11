"""Optional key browser for connectors whose data is addressed by key rather than by SQL."""

from dataclasses import dataclass
from typing import Any, Protocol


@dataclass(frozen=True)
class KeyBatch:
    #: Opaque continuation token; ``"0"`` means the iteration finished.
    cursor: str
    keys: list[bytes]


@dataclass(frozen=True)
class KeyDetails:
    exists: bool
    type: str | None
    #: Remaining lifetime in milliseconds; ``None`` for keys without an expiry.
    ttl_ms: int | None


class KeyspaceProvider(Protocol):
    def scan(self, connection: Any, cursor: str, match: bytes | None, count: int) -> KeyBatch:
        """Continue a cursor-based iteration; may return an empty or duplicated batch, never more than ``count`` keys."""
        ...

    def describe(self, connection: Any, key: bytes) -> KeyDetails:
        """Type and expiry of one key, read when it is selected."""
        ...
