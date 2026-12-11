"""Editable connection parameters declared by a connector and rendered by the client."""

from dataclasses import dataclass


@dataclass(frozen=True)
class Parameter:
    key: str
    label: str
    minimum: int | None = None
    maximum: int | None = None
    choices: tuple[str, ...] = ()

    def parse(self, value: str) -> str | int | bool:
        if not isinstance(value, str) or not value.strip() or len(value) > 256 or not value.isprintable():
            raise ValueError(f"{self.label} requires a printable value of up to 256 characters.")
        if self.minimum is not None and self.maximum is not None:
            if not value.isascii() or not value.isdecimal() or not self.minimum <= int(value) <= self.maximum:
                raise ValueError(f"{self.label} must be a whole number from {self.minimum} to {self.maximum}.")
            return int(value)
        if self.choices and value not in self.choices:
            raise ValueError(f"Choose a listed value for {self.label}.")
        if self.choices == BOOLEAN:
            return value == "true"
        return value


BOOLEAN = ("true", "false")
CONNECT_TIMEOUT = Parameter("connect_timeout", "Connection timeout (seconds)", 1, 300)
