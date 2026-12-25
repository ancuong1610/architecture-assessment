"""The contract a transport fulfils."""

from dataclasses import dataclass
from typing import Protocol


@dataclass(frozen=True)
class FoundDevice:
    """A device returned by a scan."""

    address: str
    name: str


class Transport(Protocol):
    """Operations the hub needs from a transport."""

    def scan(self, timeout): ...

    def connect(self, address): ...

    def write(self, data): ...

    def disconnect(self): ...
