"""Verified transport settings for a saved database connection."""

import ssl
from dataclasses import dataclass


@dataclass(frozen=True)
class VerifiedTLS:
    caFile: str = ""

    def context(self) -> ssl.SSLContext:
        return ssl.create_default_context(cafile=self.caFile or None)
