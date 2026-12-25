"""Bounded log of frames."""

from collections import deque
from dataclasses import dataclass

from .port_info import DeviceKind, PortInfo


@dataclass(frozen=True)
class DiagnosticSnapshot:
    """Immutable copy of the log."""

    frames: tuple


class DiagnosticBuffer:
    """Keep the latest frames."""

    def __init__(self, size=64):
        self._frames = deque(maxlen=size)

    def record_sent(self, raw: bytes):
        """Log one outgoing frame."""
        self._frames.append(("sent", raw))

    def record_received(self, raw: bytes):
        """Log one incoming frame and decode a port change."""
        self._frames.append(("received", raw))
        return inspect_frame(raw)

    def snapshot(self):
        """Copy the log."""
        return DiagnosticSnapshot(tuple(self._frames))


def inspect_frame(raw: bytes):
    """Decode a port attachment frame."""
    if len(raw) < 2:
        return None
    return PortInfo(raw[0], DeviceKind.MOTOR if raw[1] else DeviceKind.LIGHT)
