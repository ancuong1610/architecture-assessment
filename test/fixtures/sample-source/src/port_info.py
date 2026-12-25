"""Which device sits on which port."""

from dataclasses import dataclass
from enum import Enum


class DeviceKind(Enum):
    """Kinds of device the sample knows."""

    MOTOR = "motor"
    LIGHT = "light"


@dataclass(frozen=True)
class PortInfo:
    """One occupied port."""

    port_id: int
    kind: DeviceKind


class PortTable:
    """Mutable record of occupied ports."""

    def __init__(self):
        self._entries = {}

    def apply(self, info: PortInfo):
        """Record a device on a port."""
        self._entries[info.port_id] = info

    def get(self, port_id: int):
        """Return the device on a port."""
        return self._entries.get(port_id)

    def snapshot(self):
        """Return all occupied ports."""
        return tuple(self._entries.values())

    def clear(self):
        """Forget every port."""
        self._entries.clear()
