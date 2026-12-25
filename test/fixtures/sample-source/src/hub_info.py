"""Value types describing a hub."""

from dataclasses import dataclass
from enum import Enum


class HubState(Enum):
    """Where a hub is in its lifecycle."""

    IDLE = "idle"
    CONNECTED = "connected"
    CLOSED = "closed"


@dataclass(frozen=True)
class HubInfo:
    """One hub seen during a scan."""

    address: str
    name: str
