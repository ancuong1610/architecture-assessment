"""A light bound to one port."""

from typing import TYPE_CHECKING

from .port_info import PortInfo

if TYPE_CHECKING:
    from .demohub import DemoHub


class Light:
    """Control the light on one port."""

    def __init__(self, hub: "DemoHub", info: PortInfo):
        self._hub = hub
        self._info = info

    def set_brightness(self, level: int):
        """Set the light level."""
        if not 0 <= level <= 100:
            raise ValueError("level out of range")
        self._hub._set_light_level(self._info, level)

    def off(self):
        """Turn the light off."""
        self.set_brightness(0)
